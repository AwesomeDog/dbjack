package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

func (s *server) handleDDL(w http.ResponseWriter, r *http.Request) {
	var req nodeReq
	if !readJSON(w, r, &req) {
		return
	}
	d := s.byID[req.DS]
	if d == nil {
		writeErr(w, errors.New("unknown data source"))
		return
	}
	ddl, err := d.ddl(r.Context(), req.NS, req.Kind, req.Object, nil)
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, map[string]string{"ddl": ddl})
}

func mysqlShowCreate(ctx context.Context, p *sql.DB, kind, db, name string) (string, error) {
	rows, err := p.QueryContext(ctx, "SHOW CREATE "+kind+" "+qualified("mysql", []string{db}, name))
	if err != nil {
		return "", err
	}
	defer rows.Close()
	cols, _ := rows.Columns()
	if !rows.Next() {
		return "", fmt.Errorf("%s %s not found", strings.ToLower(kind), name)
	}
	vals := make([]sql.NullString, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	if err := rows.Scan(ptrs...); err != nil {
		return "", err
	}
	for i, c := range cols {
		if strings.HasPrefix(c, "Create ") || c == "SQL Original Statement" {
			return vals[i].String, nil
		}
	}
	return vals[1].String, nil
}

// ddl returns the definition of one object. schemaOverride rewrites the schema (Copy Table to; PostgreSQL, SQL Server, Oracle).
func (d *dataSource) ddl(ctx context.Context, ns []string, kind, name string, schemaOverride *string) (string, error) {
	if d.Engine == "kafka" {
		return d.kafkaDDL(ctx, name)
	}
	p, err := d.pool(ctx, dbKey(d.Engine, ns))
	if err != nil {
		return "", err
	}
	switch d.Engine {
	case "mysql":
		k := map[string]string{"table": "TABLE", "view": "VIEW", "trigger": "TRIGGER", "event": "EVENT"}[kind]
		if kind == "routine" {
			var typ string
			if err := p.QueryRowContext(ctx, "SELECT ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?", nsAt(ns, 0), name).Scan(&typ); err != nil {
				return "", err
			}
			k = typ
		}
		if k == "" {
			return "", fmt.Errorf("no DDL for %s", kind)
		}
		s, err := mysqlShowCreate(ctx, p, k, nsAt(ns, 0), name)
		if err != nil {
			return "", err
		}
		if k == "PROCEDURE" || k == "FUNCTION" || k == "TRIGGER" || k == "EVENT" {
			return "DELIMITER ;;\n" + s + ";;\nDELIMITER ;\n", nil
		}
		return s + ";\n", nil
	case "sqlite":
		rows, err := queryStrings(ctx, p, "SELECT sql FROM "+sqliteSchema(ns)+" WHERE (name = ? OR (tbl_name = ? AND type IN ('index','trigger') AND ? = 'table')) AND sql IS NOT NULL ORDER BY name <> ?, type", name, name, kind, name)
		if err != nil {
			return "", err
		}
		var b strings.Builder
		for _, r := range rows {
			b.WriteString(r[0] + ";\n\n")
		}
		if b.Len() == 0 {
			return "", fmt.Errorf("%s not found", name)
		}
		return b.String(), nil
	case "sqlserver":
		target := nsAt(ns, 1)
		if schemaOverride != nil {
			target = *schemaOverride
		}
		return mssqlDDL(ctx, p, ns, target, kind, name)
	case "oracle":
		target := nsAt(ns, 0)
		if schemaOverride != nil {
			target = *schemaOverride
		}
		return oraDDL(ctx, p, nsAt(ns, 0), target, kind, name)
	case "elasticsearch":
		return d.esDDL(ctx, name)
	default:
		schema := nsAt(ns, 1)
		target := schema
		if schemaOverride != nil {
			target = *schemaOverride
		}
		return pgDDL(ctx, p, schema, target, kind, name)
	}
}

func pgDDL(ctx context.Context, p *sql.DB, schema, target, kind, name string) (string, error) {
	q := quoteIdent("postgres", target) + "." + quoteIdent("postgres", name)
	switch kind {
	case "table", "view", "matview", "sequence":
		t := &tableInfo{Options: map[string]string{}}
		if err := pgTableInfo(ctx, p, schema, name, t); err != nil {
			return "", err
		}
		switch t.Kind {
		case "view", "matview":
			var def string
			if err := p.QueryRowContext(ctx, "SELECT pg_get_viewdef($1::oid, true)", t.oid).Scan(&def); err != nil {
				return "", err
			}
			if t.Kind == "view" {
				return "CREATE OR REPLACE VIEW " + q + " AS\n" + def + "\n", nil
			}
			out := "CREATE MATERIALIZED VIEW " + q + " AS\n" + strings.TrimSuffix(strings.TrimSpace(def), ";") + ";\n"
			for _, ix := range t.Indexes {
				out += "\n" + ix.Def + ";\n"
			}
			return out, nil
		case "sequence":
			return pgSequenceDDL(ctx, p, schema, target, name)
		}
		return pgTableDDL(ctx, p, schema, target, name, t)
	case "routine":
		var def string
		err := p.QueryRowContext(ctx, `SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = $1 AND p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' = $2`, schema, name).Scan(&def)
		return strings.TrimSpace(def) + ";\n", err
	case "type":
		return pgTypeDDL(ctx, p, schema, target, name)
	case "trigger":
		var def string
		err := p.QueryRowContext(ctx, `SELECT pg_get_triggerdef(t.oid, true) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = $1 AND t.tgname = $2 LIMIT 1`, schema, name).Scan(&def)
		return def + ";\n", err
	}
	return "", fmt.Errorf("no DDL for %s", kind)
}

func pgSequenceDDL(ctx context.Context, p *sql.DB, schema, target, name string) (string, error) {
	var typ, start, minv, maxv, inc, cache string
	var cycle bool
	err := p.QueryRowContext(ctx, `SELECT data_type::text, start_value::text, min_value::text, max_value::text, increment_by::text, cycle, cache_size::text
		FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2`, schema, name).Scan(&typ, &start, &minv, &maxv, &inc, &cycle, &cache)
	if err != nil {
		return "", err
	}
	s := fmt.Sprintf("CREATE SEQUENCE %s.%s\n    AS %s\n    INCREMENT BY %s\n    MINVALUE %s\n    MAXVALUE %s\n    START WITH %s\n    CACHE %s",
		quoteIdent("postgres", target), quoteIdent("postgres", name), typ, inc, minv, maxv, start, cache)
	if cycle {
		s += "\n    CYCLE"
	}
	return s + ";\n", nil
}

func pgTypeDDL(ctx context.Context, p *sql.DB, schema, target, name string) (string, error) {
	var oid uint32
	var typtype string
	err := p.QueryRowContext(ctx, `SELECT t.oid, t.typtype::text FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typname = $2`, schema, name).Scan(&oid, &typtype)
	if err != nil {
		return "", err
	}
	q := quoteIdent("postgres", target) + "." + quoteIdent("postgres", name)
	switch typtype {
	case "e":
		rows, err := queryStrings(ctx, p, "SELECT enumlabel FROM pg_enum WHERE enumtypid = $1::oid ORDER BY enumsortorder", oid)
		if err != nil {
			return "", err
		}
		var labels []string
		for _, r := range rows {
			labels = append(labels, sqlLiteral("postgres", r[0]))
		}
		return "CREATE TYPE " + q + " AS ENUM (" + strings.Join(labels, ", ") + ");\n", nil
	case "c":
		rows, err := queryStrings(ctx, p, `SELECT a.attname, format_type(a.atttypid, a.atttypmod) FROM pg_type t JOIN pg_attribute a ON a.attrelid = t.typrelid
			WHERE t.oid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, oid)
		if err != nil {
			return "", err
		}
		var attrs []string
		for _, r := range rows {
			attrs = append(attrs, "    "+quoteIdent("postgres", r[0])+" "+r[1])
		}
		return "CREATE TYPE " + q + " AS (\n" + strings.Join(attrs, ",\n") + "\n);\n", nil
	case "d":
		var base, def string
		var notNull bool
		if err := p.QueryRowContext(ctx, "SELECT format_type(typbasetype, typtypmod), coalesce(typdefault, ''), typnotnull FROM pg_type WHERE oid = $1::oid", oid).Scan(&base, &def, &notNull); err != nil {
			return "", err
		}
		s := "CREATE DOMAIN " + q + " AS " + base
		if def != "" {
			s += " DEFAULT " + def
		}
		if notNull {
			s += " NOT NULL"
		}
		rows, _ := queryStrings(ctx, p, "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE contypid = $1::oid", oid)
		for _, r := range rows {
			s += "\n    CONSTRAINT " + quoteIdent("postgres", r[0]) + " " + r[1]
		}
		return s + ";\n", nil
	case "r":
		var sub string
		if err := p.QueryRowContext(ctx, "SELECT format_type(rngsubtype, NULL) FROM pg_range WHERE rngtypid = $1::oid", oid).Scan(&sub); err != nil {
			return "", err
		}
		return "CREATE TYPE " + q + " AS RANGE (SUBTYPE = " + sub + ");\n", nil
	}
	return "", fmt.Errorf("unsupported type kind %s", typtype)
}

// pgTableDDL rebuilds a table definition with its dependencies in creation order.
func pgTableDDL(ctx context.Context, p *sql.DB, schema, target, name string, t *tableInfo) (string, error) {
	qi := func(s string) string { return quoteIdent("postgres", s) }
	q := qi(target) + "." + qi(name)
	var b strings.Builder
	// Dependencies: user types used by columns.
	deps, _ := queryStrings(ctx, p, `SELECT DISTINCT n.nspname, t.typname FROM pg_attribute a
		JOIN pg_type at ON at.oid = a.atttypid
		JOIN pg_type t ON t.oid = CASE WHEN at.typcategory = 'A' THEN at.typelem ELSE at.oid END
		JOIN pg_namespace n ON n.oid = t.typnamespace
		WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped AND t.typtype IN ('e','d','c','r')
		AND n.nspname NOT IN ('pg_catalog', 'information_schema')`, t.oid)
	for _, r := range deps {
		tgt := r[0]
		if r[0] == schema {
			tgt = target
		}
		if s, err := pgTypeDDL(ctx, p, r[0], tgt, r[1]); err == nil {
			b.WriteString(s + "\n")
		}
	}
	// Sequences owned by serial columns.
	seqs, _ := queryStrings(ctx, p, `SELECT n.nspname, s.relname, a.attname FROM pg_depend dp
		JOIN pg_class s ON s.oid = dp.objid AND s.relkind = 'S' JOIN pg_namespace n ON n.oid = s.relnamespace
		JOIN pg_attribute a ON a.attrelid = dp.refobjid AND a.attnum = dp.refobjsubid
		WHERE dp.refobjid = $1::oid AND dp.deptype = 'a'`, t.oid)
	for _, r := range seqs {
		tgt := r[0]
		if r[0] == schema {
			tgt = target
		}
		if s, err := pgSequenceDDL(ctx, p, r[0], tgt, r[1]); err == nil {
			b.WriteString(s + "\n")
		}
	}
	var lines []string
	for _, c := range t.Columns {
		l := "    " + qi(c.Name) + " " + c.Type
		switch {
		case c.Generated:
			l += " GENERATED ALWAYS AS (" + c.Default + ") STORED"
		case c.Identity == "a":
			l += " GENERATED ALWAYS AS IDENTITY"
		case c.Identity == "d":
			l += " GENERATED BY DEFAULT AS IDENTITY"
		case c.Default != "":
			def := c.Default
			if target != schema {
				def = strings.ReplaceAll(def, "'"+schema+".", "'"+target+".")
			}
			l += " DEFAULT " + def
		}
		if !c.Nullable {
			l += " NOT NULL"
		}
		lines = append(lines, l)
	}
	cons, _ := queryStrings(ctx, p, "SELECT conname, pg_get_constraintdef(oid), contype::text FROM pg_constraint WHERE conrelid = $1::oid ORDER BY contype <> 'p', conname", t.oid)
	var fks []string
	for _, r := range cons {
		switch r[2] {
		case "f":
			fks = append(fks, "ALTER TABLE "+q+"\n    ADD CONSTRAINT "+qi(r[0])+" "+r[1]+";\n")
		case "p", "u", "c", "x":
			lines = append(lines, "    CONSTRAINT "+qi(r[0])+" "+r[1])
		}
	}
	b.WriteString("CREATE TABLE " + q + "\n(\n" + strings.Join(lines, ",\n") + "\n)")
	if t.Partition != "" {
		b.WriteString("\n" + t.Partition)
	}
	b.WriteString(";\n")
	for _, r := range seqs {
		tgt := r[0]
		if r[0] == schema {
			tgt = target
		}
		b.WriteString("\nALTER SEQUENCE " + qi(tgt) + "." + qi(r[1]) + " OWNED BY " + q + "." + qi(r[2]) + ";\n")
	}
	if t.Comment != "" {
		b.WriteString("\nCOMMENT ON TABLE " + q + " IS " + sqlLiteral("postgres", t.Comment) + ";\n")
	}
	for _, c := range t.Columns {
		if c.Comment != "" {
			b.WriteString("\nCOMMENT ON COLUMN " + q + "." + qi(c.Name) + " IS " + sqlLiteral("postgres", c.Comment) + ";\n")
		}
	}
	idx, _ := queryStrings(ctx, p, `SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indrelid = $1::oid
		AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p','u','x'))`, t.oid)
	for _, r := range idx {
		def := r[0]
		if target != schema {
			def = strings.Replace(def, " ON "+qi(schema)+".", " ON "+qi(target)+".", 1)
			def = strings.Replace(def, " ON "+schema+".", " ON "+qi(target)+".", 1)
		}
		b.WriteString("\n" + def + ";\n")
	}
	for _, f := range fks {
		b.WriteString("\n" + f)
	}
	for _, tr := range t.Triggers {
		b.WriteString("\n" + tr.Def + ";\n")
	}
	return b.String(), nil
}

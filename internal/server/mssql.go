package server

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
)

// SQL Server catalog queries use three-part names ([db].sys.…) so they work on any pooled connection.

func sysDB(db string) string { return quoteIdent("sqlserver", db) + ".sys." }

func mssqlSchemas(ctx context.Context, p *sql.DB, db string) ([]node, error) {
	rows, err := queryStrings(ctx, p, "SELECT name FROM "+sysDB(db)+"schemas WHERE schema_id < 16384 AND name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') ORDER BY name")
	if err != nil {
		return nil, err
	}
	var out []node
	for _, r := range rows {
		out = append(out, node{Kind: "schema", Name: r[0], NS: []string{db, r[0]}})
	}
	return out, nil
}

func mssqlObjects(ctx context.Context, p *sql.DB, ns []string) ([]node, error) {
	sys := sysDB(nsAt(ns, 0))
	var tables, views, routines, triggers, sequences, types []node
	rows, err := queryStrings(ctx, p, `SELECT o.name, o.type, ISNULL(r.n, -1), ISNULL(a.bytes, 0), ISNULL(CAST(ep.value AS nvarchar(4000)), '')
		FROM `+sys+`objects o JOIN `+sys+`schemas s ON s.schema_id = o.schema_id
		LEFT JOIN (SELECT object_id, SUM(rows) n FROM `+sys+`partitions WHERE index_id IN (0, 1) GROUP BY object_id) r ON r.object_id = o.object_id
		LEFT JOIN (SELECT p.object_id, SUM(u.total_pages) * 8192 bytes FROM `+sys+`partitions p JOIN `+sys+`allocation_units u ON u.container_id = p.partition_id GROUP BY p.object_id) a ON a.object_id = o.object_id
		LEFT JOIN `+sys+`extended_properties ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'
		WHERE s.name = @p1 AND o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF', 'PC', 'FS', 'FT', 'SO') ORDER BY o.name`, nsAt(ns, 1))
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		n := node{Kind: "table", Name: r[0], NS: ns, Object: r[0], Detail: r[4]}
		switch strings.TrimSpace(r[1]) {
		case "U":
			rc, _ := strconv.ParseInt(r[2], 10, 64)
			sz, _ := strconv.ParseInt(r[3], 10, 64)
			n.Hover = fmt.Sprintf("~%d rows · %s (statistics)", rc, human(sz))
			tables = append(tables, n)
		case "V":
			n.Kind, n.Detail = "view", ""
			views = append(views, n)
		case "SO":
			n.Kind, n.Detail, n.Leaf = "sequence", "", true
			sequences = append(sequences, n)
		case "P", "PC":
			n.Kind, n.Detail, n.Leaf = "routine", "procedure", true
			routines = append(routines, n)
		default:
			n.Kind, n.Detail, n.Leaf = "routine", "function", true
			routines = append(routines, n)
		}
	}
	rows, _ = queryStrings(ctx, p, "SELECT t.name, o.name FROM "+sys+"triggers t JOIN "+sys+"objects o ON o.object_id = t.parent_id JOIN "+sys+"schemas s ON s.schema_id = o.schema_id WHERE s.name = @p1 ORDER BY t.name", nsAt(ns, 1))
	for _, r := range rows {
		triggers = append(triggers, node{Kind: "trigger", Name: r[0], NS: ns, Object: r[0], Detail: r[1], Leaf: true})
	}
	rows, _ = queryStrings(ctx, p, "SELECT t.name FROM "+sys+"types t JOIN "+sys+"schemas s ON s.schema_id = t.schema_id WHERE t.is_user_defined = 1 AND s.name = @p1 ORDER BY t.name", nsAt(ns, 1))
	for _, r := range rows {
		types = append(types, node{Kind: "type", Name: r[0], NS: ns, Object: r[0], Leaf: true})
	}
	return []node{folder("tables", ns, "", tables), folder("views", ns, "", views), folder("routines", ns, "", routines),
		folder("triggers", ns, "", triggers), folder("sequences", ns, "", sequences), folder("types", ns, "", types)}, nil
}

func mssqlColumns(ctx context.Context, p *sql.DB, ns []string) ([][]string, error) {
	if len(ns) < 2 {
		return nil, fmt.Errorf("namespace must be database/schema, got %q", ns)
	}
	sys := sysDB(nsAt(ns, 0))
	return queryStrings(ctx, p, "SELECT o.name, c.name FROM "+sys+"columns c JOIN "+sys+"objects o ON o.object_id = c.object_id JOIN "+sys+"schemas s ON s.schema_id = o.schema_id WHERE s.name = @p1 AND o.type IN ('U', 'V') ORDER BY o.name, c.column_id", nsAt(ns, 1))
}

func mssqlNames(ctx context.Context, p *sql.DB) ([]objName, error) {
	dbs, err := queryStrings(ctx, p, "SELECT name FROM sys.databases WHERE HAS_DBACCESS(name) = 1 AND database_id > 4")
	if err != nil {
		return nil, err
	}
	out := []objName{}
	for _, db := range dbs {
		sys := sysDB(db[0])
		rows, err := queryStrings(ctx, p, "SELECT s.name, o.name, CASE WHEN o.type = 'U' THEN 'table' WHEN o.type = 'V' THEN 'view' WHEN o.type = 'SO' THEN 'sequence' ELSE 'routine' END FROM "+sys+"objects o JOIN "+sys+"schemas s ON s.schema_id = o.schema_id WHERE o.is_ms_shipped = 0 AND o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF', 'SO')")
		if err != nil {
			continue
		}
		for _, r := range rows {
			out = append(out, objName{Kind: r[2], NS: []string{db[0], r[0]}, Name: r[1]})
		}
	}
	return out, nil
}

// stripParens removes the redundant outer parentheses SQL Server stores around defaults and checks: ((0)) → 0.
func stripParens(s string) string {
	for len(s) >= 2 && s[0] == '(' && s[len(s)-1] == ')' {
		depth := 0
		for i, c := range s {
			if c == '(' {
				depth++
			} else if c == ')' {
				depth--
			}
			if depth == 0 && i < len(s)-1 {
				return s
			}
		}
		s = s[1 : len(s)-1]
	}
	return s
}

func mssqlType(name, maxLen, prec, scale string) string {
	n, _ := strconv.Atoi(maxLen)
	switch name {
	case "varchar", "char", "varbinary", "binary":
		if n < 0 {
			return name + "(max)"
		}
		return name + "(" + maxLen + ")"
	case "nvarchar", "nchar":
		if n < 0 {
			return name + "(max)"
		}
		return name + "(" + strconv.Itoa(n/2) + ")"
	case "decimal", "numeric":
		return name + "(" + prec + "," + scale + ")"
	case "datetime2", "time", "datetimeoffset":
		if scale != "7" {
			return name + "(" + scale + ")"
		}
	}
	return name
}

func mssqlObjectID(ctx context.Context, p *sql.DB, db, schema, name string) (int64, string, error) {
	sys := sysDB(db)
	var id int64
	var typ string
	err := p.QueryRowContext(ctx, "SELECT o.object_id, o.type FROM "+sys+"objects o JOIN "+sys+"schemas s ON s.schema_id = o.schema_id WHERE s.name = @p1 AND o.name = @p2", schema, name).Scan(&id, &typ)
	if err == sql.ErrNoRows {
		return 0, "", fmt.Errorf("object %s.%s not found", schema, name)
	}
	return id, strings.TrimSpace(typ), err
}

func mssqlTableInfo(ctx context.Context, p *sql.DB, ns []string, table string, t *tableInfo) error {
	sys := sysDB(nsAt(ns, 0))
	id, typ, err := mssqlObjectID(ctx, p, nsAt(ns, 0), nsAt(ns, 1), table)
	if err != nil {
		return err
	}
	t.Kind = map[string]string{"U": "table", "V": "view"}[typ]
	p.QueryRowContext(ctx, "SELECT ISNULL(CAST(value AS nvarchar(4000)), '') FROM "+sys+"extended_properties WHERE class = 1 AND major_id = @p1 AND minor_id = 0 AND name = 'MS_Description'", id).Scan(&t.Comment)
	t.Options["comment"] = t.Comment
	rows, err := queryStrings(ctx, p, `SELECT c.name, ty.name, c.max_length, c.precision, c.scale, c.is_nullable, ISNULL(dc.definition, ''),
			ISNULL(CAST(ep.value AS nvarchar(4000)), ''), c.is_identity, c.is_computed, ISNULL(cc.definition, ''), ISNULL(dc.name, '')
		FROM `+sys+`columns c JOIN `+sys+`types ty ON ty.user_type_id = c.user_type_id
		LEFT JOIN `+sys+`default_constraints dc ON dc.object_id = c.default_object_id
		LEFT JOIN `+sys+`computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
		LEFT JOIN `+sys+`extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
		WHERE c.object_id = @p1 ORDER BY c.column_id`, id)
	if err != nil {
		return err
	}
	for _, r := range rows {
		c := tableColumn{Name: r[0], Type: mssqlType(r[1], r[2], r[3], r[4]), Nullable: r[5] == "true", Default: stripParens(r[6]), Comment: r[7], Extra: r[11]}
		if r[8] == "true" {
			c.Identity = "a"
		}
		if r[9] == "true" {
			c.Generated, c.Default = true, stripParens(r[10])
		}
		t.Columns = append(t.Columns, c)
	}
	rows, _ = queryStrings(ctx, p, `SELECT i.name, i.is_unique, i.is_primary_key, c.name FROM `+sys+`indexes i
		JOIN `+sys+`index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
		JOIN `+sys+`columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
		WHERE i.object_id = @p1 AND i.name IS NOT NULL ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal`, id)
	for _, r := range rows {
		if r[2] == "true" {
			for i := range t.Columns {
				if t.Columns[i].Name == r[3] {
					t.Columns[i].PK = true
				}
			}
		}
		if n := len(t.Indexes); n > 0 && t.Indexes[n-1].Name == r[0] {
			t.Indexes[n-1].Columns = append(t.Indexes[n-1].Columns, r[3])
			continue
		}
		t.Indexes = append(t.Indexes, tableIndex{Name: r[0], Columns: []string{r[3]}, Unique: r[1] == "true", Primary: r[2] == "true"})
	}
	rows, _ = queryStrings(ctx, p, `SELECT fk.name, pc.name, rs.name, rt.name, rc.name, fk.update_referential_action_desc, fk.delete_referential_action_desc
		FROM `+sys+`foreign_keys fk JOIN `+sys+`foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
		JOIN `+sys+`columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
		JOIN `+sys+`objects rt ON rt.object_id = fkc.referenced_object_id JOIN `+sys+`schemas rs ON rs.schema_id = rt.schema_id
		JOIN `+sys+`columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
		WHERE fk.parent_object_id = @p1 ORDER BY fk.name, fkc.constraint_column_id`, id)
	for _, r := range rows {
		if n := len(t.FKs); n > 0 && t.FKs[n-1].Name == r[0] {
			t.FKs[n-1].Columns = append(t.FKs[n-1].Columns, r[1])
			t.FKs[n-1].RefColumns = append(t.FKs[n-1].RefColumns, r[4])
			continue
		}
		t.FKs = append(t.FKs, tableFK{Name: r[0], Columns: []string{r[1]}, RefSchema: r[2], RefTable: r[3], RefColumns: []string{r[4]},
			OnUpdate: strings.ReplaceAll(r[5], "_", " "), OnDelete: strings.ReplaceAll(r[6], "_", " ")})
	}
	rows, _ = queryStrings(ctx, p, "SELECT name, definition FROM "+sys+"check_constraints WHERE parent_object_id = @p1 ORDER BY name", id)
	for _, r := range rows {
		t.Checks = append(t.Checks, tableCheck{Name: r[0], Expr: stripParens(r[1])})
	}
	rows, _ = queryStrings(ctx, p, "SELECT t.name, ISNULL(m.definition, '') FROM "+sys+"triggers t LEFT JOIN "+sys+"sql_modules m ON m.object_id = t.object_id WHERE t.parent_id = @p1 ORDER BY t.name", id)
	for _, r := range rows {
		t.Triggers = append(t.Triggers, tableTrigger{Name: r[0], Def: r[1]})
	}
	return nil
}

// mssqlDDL rebuilds tables from the catalog; modules (views, routines, triggers) come from sys.sql_modules.
func mssqlDDL(ctx context.Context, p *sql.DB, ns []string, target, kind, name string) (string, error) {
	sys := sysDB(nsAt(ns, 0))
	qi := func(s string) string { return quoteIdent("sqlserver", s) }
	q := qi(target) + "." + qi(name)
	id, typ, err := mssqlObjectID(ctx, p, nsAt(ns, 0), nsAt(ns, 1), name)
	if kind == "type" {
		var base, maxLen, prec, scale string
		var nullable bool
		err := p.QueryRowContext(ctx, "SELECT TYPE_NAME(t.system_type_id), t.max_length, t.precision, t.scale, t.is_nullable FROM "+sys+"types t JOIN "+sys+"schemas s ON s.schema_id = t.schema_id WHERE s.name = @p1 AND t.name = @p2", nsAt(ns, 1), name).Scan(&base, &maxLen, &prec, &scale, &nullable)
		if err != nil {
			return "", err
		}
		s := "CREATE TYPE " + q + " FROM " + mssqlType(base, maxLen, prec, scale)
		if !nullable {
			s += " NOT NULL"
		}
		return s + ";\n", nil
	}
	if err != nil {
		return "", err
	}
	switch typ {
	case "U":
	case "SO":
		var dtype, start, inc, minv, maxv string
		var cycle bool
		err := p.QueryRowContext(ctx, "SELECT TYPE_NAME(system_type_id), CAST(start_value AS nvarchar(40)), CAST(increment AS nvarchar(40)), CAST(minimum_value AS nvarchar(40)), CAST(maximum_value AS nvarchar(40)), is_cycling FROM "+sys+"sequences WHERE object_id = @p1", id).Scan(&dtype, &start, &inc, &minv, &maxv, &cycle)
		if err != nil {
			return "", err
		}
		s := fmt.Sprintf("CREATE SEQUENCE %s\n    AS %s\n    START WITH %s\n    INCREMENT BY %s\n    MINVALUE %s\n    MAXVALUE %s", q, dtype, start, inc, minv, maxv)
		if cycle {
			s += "\n    CYCLE"
		}
		return s + ";\n", nil
	default:
		var def sql.NullString
		if err := p.QueryRowContext(ctx, "SELECT definition FROM "+sys+"sql_modules WHERE object_id = @p1", id).Scan(&def); err != nil {
			return "", err
		}
		if !def.Valid {
			return "", fmt.Errorf("the definition of %s is encrypted", name)
		}
		return strings.TrimSpace(def.String) + "\ngo\n", nil
	}
	t := &tableInfo{Options: map[string]string{}}
	if err := mssqlTableInfo(ctx, p, ns, name, t); err != nil {
		return "", err
	}
	ident := map[string]string{}
	rows, _ := queryStrings(ctx, p, "SELECT name, CAST(seed_value AS nvarchar(40)), CAST(increment_value AS nvarchar(40)) FROM "+sys+"identity_columns WHERE object_id = @p1", id)
	for _, r := range rows {
		ident[r[0]] = "IDENTITY(" + r[1] + "," + r[2] + ")"
	}
	var lines []string
	for _, c := range t.Columns {
		if c.Generated {
			lines = append(lines, "    "+qi(c.Name)+" AS ("+c.Default+")")
			continue
		}
		l := "    " + qi(c.Name) + " " + c.Type
		if c.Identity != "" {
			l += " " + ident[c.Name]
		}
		if !c.Nullable {
			l += " NOT NULL"
		}
		if c.Default != "" {
			if c.Extra != "" && !strings.HasPrefix(c.Extra, "DF__") {
				l += " CONSTRAINT " + qi(c.Extra)
			}
			l += " DEFAULT " + c.Default
		}
		lines = append(lines, l)
	}
	var after []string
	rows, _ = queryStrings(ctx, p, `SELECT i.name, i.is_primary_key, i.is_unique_constraint, i.is_unique, i.type_desc,
			STUFF((SELECT ', ' + QUOTENAME(c.name) + CASE WHEN ic.is_descending_key = 1 THEN ' DESC' ELSE '' END FROM `+sys+`index_columns ic
				JOIN `+sys+`columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
				WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 ORDER BY ic.key_ordinal FOR XML PATH('')), 1, 2, ''),
			ISNULL(STUFF((SELECT ', ' + QUOTENAME(c.name) FROM `+sys+`index_columns ic JOIN `+sys+`columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
				WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1 FOR XML PATH('')), 1, 2, ''), ''),
			ISNULL(i.filter_definition, '')
		FROM `+sys+`indexes i WHERE i.object_id = @p1 AND i.name IS NOT NULL ORDER BY i.is_primary_key DESC, i.name`, id)
	for _, r := range rows {
		clustered := r[4] == "CLUSTERED"
		switch {
		case r[1] == "true" || r[2] == "true":
			kw := "UNIQUE"
			if r[1] == "true" {
				kw = "PRIMARY KEY"
			}
			if clustered && r[2] == "true" {
				kw += " CLUSTERED"
			} else if !clustered && r[1] == "true" {
				kw += " NONCLUSTERED"
			}
			lines = append(lines, "    CONSTRAINT "+qi(r[0])+" "+kw+" ("+r[5]+")")
		default:
			s := "CREATE "
			if r[3] == "true" {
				s += "UNIQUE "
			}
			if r[4] == "CLUSTERED" {
				s += "CLUSTERED "
			}
			s += "INDEX " + qi(r[0]) + " ON " + q + " (" + r[5] + ")"
			if r[6] != "" {
				s += " INCLUDE (" + r[6] + ")"
			}
			if r[7] != "" {
				s += " WHERE " + r[7]
			}
			after = append(after, s+";\n")
		}
	}
	for _, ck := range t.Checks {
		lines = append(lines, "    CONSTRAINT "+qi(ck.Name)+" CHECK ("+ck.Expr+")")
	}
	var b strings.Builder
	b.WriteString("CREATE TABLE " + q + "\n(\n" + strings.Join(lines, ",\n") + "\n);\n")
	for _, s := range after {
		b.WriteString("\n" + s)
	}
	prop := func(value, level2 string) string {
		s := "EXEC sp_addextendedproperty 'MS_Description', " + sqlLiteral("sqlserver", value) + ", 'SCHEMA', " + sqlLiteral("sqlserver", target) + ", 'TABLE', " + sqlLiteral("sqlserver", name)
		if level2 != "" {
			s += ", 'COLUMN', " + sqlLiteral("sqlserver", level2)
		}
		return "\n" + s + ";\n"
	}
	if t.Comment != "" {
		b.WriteString(prop(t.Comment, ""))
	}
	for _, c := range t.Columns {
		if c.Comment != "" {
			b.WriteString(prop(c.Comment, c.Name))
		}
	}
	for _, fk := range t.FKs {
		cols := make([]string, len(fk.Columns))
		for i, c := range fk.Columns {
			cols[i] = qi(c)
		}
		refs := make([]string, len(fk.RefColumns))
		for i, c := range fk.RefColumns {
			refs[i] = qi(c)
		}
		refSchema := fk.RefSchema
		if refSchema == nsAt(ns, 1) {
			refSchema = target
		}
		s := "\nALTER TABLE " + q + "\n    ADD CONSTRAINT " + qi(fk.Name) + " FOREIGN KEY (" + strings.Join(cols, ", ") + ") REFERENCES " + qi(refSchema) + "." + qi(fk.RefTable) + " (" + strings.Join(refs, ", ") + ")"
		if fk.OnDelete != "NO ACTION" {
			s += " ON DELETE " + fk.OnDelete
		}
		if fk.OnUpdate != "NO ACTION" {
			s += " ON UPDATE " + fk.OnUpdate
		}
		b.WriteString(s + ";\n")
	}
	for _, tr := range t.Triggers {
		if tr.Def != "" {
			b.WriteString("\ngo\n" + strings.TrimSpace(tr.Def) + "\ngo\n")
		}
	}
	return b.String(), nil
}

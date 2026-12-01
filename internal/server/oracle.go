package server

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
)

// Oracle: a schema is a user; only non Oracle-maintained schemas (plus the current one) are listed.

const oraSchemas = "SELECT username FROM all_users WHERE oracle_maintained = 'N' OR username = USER"

func oraSchemaNodes(ctx context.Context, p *sql.DB) ([]node, error) {
	rows, err := queryStrings(ctx, p, oraSchemas+" ORDER BY username")
	if err != nil {
		return nil, err
	}
	var out []node
	for _, r := range rows {
		out = append(out, node{Kind: "schema", Name: r[0], NS: []string{r[0]}})
	}
	return out, nil
}

func oraObjects(ctx context.Context, p *sql.DB, ns []string) ([]node, error) {
	owner := nsAt(ns, 0)
	var tables, views, matviews, routines, triggers, sequences, types []node
	rows, err := queryStrings(ctx, p, `SELECT t.table_name, NVL(t.num_rows, -1), NVL(c.comments, '') FROM all_tables t
		LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name
		WHERE t.owner = :1 AND t.nested = 'NO' AND t.secondary = 'N' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type = 'IOT')
		AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name) ORDER BY t.table_name`, owner)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		n := node{Kind: "table", Name: r[0], NS: ns, Object: r[0], Detail: r[2]}
		if rc, _ := strconv.ParseInt(r[1], 10, 64); rc >= 0 {
			n.Hover = fmt.Sprintf("~%d rows (statistics)", rc)
		}
		tables = append(tables, n)
	}
	rows, _ = queryStrings(ctx, p, `SELECT object_name, object_type, NVL((SELECT table_name FROM all_triggers g WHERE g.owner = o.owner AND g.trigger_name = o.object_name), ' ')
		FROM all_objects o WHERE owner = :1 AND object_name NOT LIKE 'ISEQ$$%' AND object_type IN ('VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'SEQUENCE', 'TYPE')
		ORDER BY object_name`, owner)
	for _, r := range rows {
		n := node{Name: r[0], NS: ns, Object: r[0], Leaf: true}
		switch r[1] {
		case "VIEW":
			n.Kind, n.Leaf = "view", false
			views = append(views, n)
		case "MATERIALIZED VIEW":
			n.Kind, n.Leaf = "matview", false
			matviews = append(matviews, n)
		case "TRIGGER":
			n.Kind, n.Detail = "trigger", strings.TrimSpace(r[2])
			triggers = append(triggers, n)
		case "SEQUENCE":
			n.Kind = "sequence"
			sequences = append(sequences, n)
		case "TYPE":
			n.Kind = "type"
			types = append(types, n)
		default:
			n.Kind, n.Detail = "routine", strings.ToLower(r[1])
			routines = append(routines, n)
		}
	}
	return []node{folder("tables", ns, "", tables), folder("views", ns, "", views), folder("materialized views", ns, "", matviews),
		folder("routines", ns, "", routines), folder("triggers", ns, "", triggers), folder("sequences", ns, "", sequences), folder("types", ns, "", types)}, nil
}

func oraColumns(ctx context.Context, p *sql.DB, ns []string) ([][]string, error) {
	return queryStrings(ctx, p, "SELECT table_name, column_name FROM all_tab_columns WHERE owner = :1 AND table_name NOT LIKE 'BIN$%' ORDER BY table_name, column_id", nsAt(ns, 0))
}

func oraNames(ctx context.Context, p *sql.DB) ([]objName, error) {
	rows, err := queryStrings(ctx, p, `SELECT owner, object_name, object_type FROM all_objects WHERE owner IN (`+oraSchemas+`)
		AND object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'SEQUENCE') AND object_name NOT LIKE 'BIN$%'`)
	if err != nil {
		return nil, err
	}
	kinds := map[string]string{"TABLE": "table", "VIEW": "view", "MATERIALIZED VIEW": "matview", "SEQUENCE": "sequence"}
	out := []objName{}
	for _, r := range rows {
		k := kinds[r[2]]
		if k == "" {
			k = "routine"
		}
		out = append(out, objName{Kind: k, NS: []string{r[0]}, Name: r[1]})
	}
	return out, nil
}

func oraType(typ, length, prec, scale, charLen, charUsed string) string {
	switch typ {
	case "VARCHAR2", "NVARCHAR2", "CHAR", "NCHAR":
		if charUsed == "C" && typ[0] != 'N' {
			return typ + "(" + charLen + " CHAR)"
		}
		return typ + "(" + charLen + ")"
	case "RAW":
		return typ + "(" + length + ")"
	case "NUMBER":
		switch {
		case prec == "" && scale == "0":
			return "NUMBER(*,0)"
		case prec == "":
			return "NUMBER"
		case scale == "0":
			return "NUMBER(" + prec + ")"
		}
		return "NUMBER(" + prec + "," + scale + ")"
	case "FLOAT":
		return "FLOAT(" + prec + ")"
	}
	return typ
}

func oraTableInfo(ctx context.Context, p *sql.DB, ns []string, table string, t *tableInfo) error {
	owner := nsAt(ns, 0)
	rows, err := queryStrings(ctx, p, `SELECT object_type FROM all_objects WHERE owner = :1 AND object_name = :2 AND object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')
		ORDER BY DECODE(object_type, 'MATERIALIZED VIEW', 0, 1)`, owner, table)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return fmt.Errorf("table %s.%s not found", owner, table)
	}
	t.Kind = map[string]string{"TABLE": "table", "VIEW": "view", "MATERIALIZED VIEW": "matview"}[rows[0][0]]
	p.QueryRowContext(ctx, "SELECT NVL(comments, ' ') FROM all_tab_comments WHERE owner = :1 AND table_name = :2", owner, table).Scan(&t.Comment)
	t.Comment = strings.TrimSpace(t.Comment)
	t.Options["comment"] = t.Comment
	rows, err = queryStrings(ctx, p, `SELECT c.column_name, c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, c.char_used, c.nullable,
			c.data_default, NVL(m.comments, ''), NVL(i.generation_type, ''), c.virtual_column
		FROM all_tab_cols c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name
		LEFT JOIN all_tab_identity_cols i ON i.owner = c.owner AND i.table_name = c.table_name AND i.column_name = c.column_name
		WHERE c.owner = :1 AND c.table_name = :2 AND c.hidden_column = 'NO' ORDER BY c.column_id`, owner, table)
	if err != nil {
		return err
	}
	for _, r := range rows {
		c := tableColumn{Name: r[0], Type: oraType(r[1], r[2], r[3], r[4], r[5], r[6]), Nullable: r[7] == "Y", Default: strings.TrimSpace(r[8]), Comment: r[9]}
		switch r[10] {
		case "ALWAYS":
			c.Identity, c.Default = "a", ""
		case "BY DEFAULT":
			c.Identity, c.Default = "d", ""
		}
		c.Generated = r[11] == "YES"
		t.Columns = append(t.Columns, c)
	}
	pkIndex := ""
	rows, _ = queryStrings(ctx, p, `SELECT c.constraint_name, c.constraint_type, NVL(cc.column_name, ' '), NVL(c.search_condition_vc, ' '), c.generated, NVL(c.index_name, ' ')
		FROM all_constraints c LEFT JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
		WHERE c.owner = :1 AND c.table_name = :2 AND c.constraint_type IN ('P', 'C') ORDER BY c.constraint_name, cc.position`, owner, table)
	for _, r := range rows {
		switch r[1] {
		case "P":
			pkIndex = strings.TrimSpace(r[5])
			for i := range t.Columns {
				if t.Columns[i].Name == r[2] {
					t.Columns[i].PK = true
				}
			}
			if n := len(t.Indexes); n > 0 && t.Indexes[n-1].Name == r[0] {
				t.Indexes[n-1].Columns = append(t.Indexes[n-1].Columns, r[2])
			} else {
				t.Indexes = append(t.Indexes, tableIndex{Name: r[0], Columns: []string{r[2]}, Unique: true, Primary: true})
			}
		case "C":
			expr := strings.TrimSpace(r[3])
			if r[4] == "GENERATED NAME" && strings.HasSuffix(expr, " IS NOT NULL") {
				continue
			}
			if n := len(t.Checks); n == 0 || t.Checks[n-1].Name != r[0] {
				t.Checks = append(t.Checks, tableCheck{Name: r[0], Expr: expr})
			}
		}
	}
	rows, _ = queryStrings(ctx, p, `SELECT i.index_name, i.uniqueness, ic.column_name FROM all_indexes i JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
		WHERE i.table_owner = :1 AND i.table_name = :2 AND i.index_type <> 'LOB' ORDER BY i.index_name, ic.column_position`, owner, table)
	for _, r := range rows {
		if r[0] == pkIndex {
			continue
		}
		if n := len(t.Indexes); n > 0 && t.Indexes[n-1].Name == r[0] {
			t.Indexes[n-1].Columns = append(t.Indexes[n-1].Columns, r[2])
			continue
		}
		t.Indexes = append(t.Indexes, tableIndex{Name: r[0], Columns: []string{r[2]}, Unique: r[1] == "UNIQUE"})
	}
	rows, _ = queryStrings(ctx, p, `SELECT c.constraint_name, cc.column_name, rc.owner, rc.table_name, rcc.column_name, c.delete_rule
		FROM all_constraints c JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
		JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name
		JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position
		WHERE c.constraint_type = 'R' AND c.owner = :1 AND c.table_name = :2 ORDER BY c.constraint_name, cc.position`, owner, table)
	for _, r := range rows {
		if n := len(t.FKs); n > 0 && t.FKs[n-1].Name == r[0] {
			t.FKs[n-1].Columns = append(t.FKs[n-1].Columns, r[1])
			t.FKs[n-1].RefColumns = append(t.FKs[n-1].RefColumns, r[4])
			continue
		}
		t.FKs = append(t.FKs, tableFK{Name: r[0], Columns: []string{r[1]}, RefSchema: r[2], RefTable: r[3], RefColumns: []string{r[4]}, OnDelete: r[5]})
	}
	rows, _ = queryStrings(ctx, p, "SELECT trigger_name FROM all_triggers WHERE table_owner = :1 AND table_name = :2 ORDER BY trigger_name", owner, table)
	for _, r := range rows {
		t.Triggers = append(t.Triggers, tableTrigger{Name: r[0]})
	}
	return nil
}

// oraDDL uses DBMS_METADATA; tables come with their indexes, comments, foreign keys (as ALTER TABLE) and triggers.
func oraDDL(ctx context.Context, p *sql.DB, owner, target, kind, name string) (string, error) {
	conn, err := p.Conn(ctx)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_, err = conn.ExecContext(ctx, `BEGIN
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SEGMENT_ATTRIBUTES', FALSE);
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'SQLTERMINATOR', TRUE);
  DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'REF_CONSTRAINTS', FALSE);
END;`)
	if err != nil {
		return "", err
	}
	defer conn.ExecContext(context.Background(), "BEGIN DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, 'DEFAULT'); END;")
	get := func(q string, args ...any) (string, error) {
		var s sql.NullString
		err := conn.QueryRowContext(ctx, q, args...).Scan(&s)
		return strings.TrimSpace(s.String), err
	}
	typ := map[string]string{"table": "TABLE", "view": "VIEW", "matview": "MATERIALIZED_VIEW", "sequence": "SEQUENCE", "type": "TYPE", "trigger": "TRIGGER"}[kind]
	if kind == "routine" {
		if typ, err = get("SELECT object_type FROM all_objects WHERE owner = :1 AND object_name = :2 AND object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE')", owner, name); err != nil {
			return "", err
		}
	}
	if typ == "" {
		return "", fmt.Errorf("no DDL for %s", kind)
	}
	out, err := get("SELECT DBMS_METADATA.GET_DDL(:1, :2, :3) FROM DUAL", typ, name, owner)
	if err != nil {
		return "", err
	}
	parts := []string{out}
	if kind == "table" {
		idx, _ := queryStrings(ctx, p, `SELECT index_name FROM all_indexes i WHERE table_owner = :1 AND table_name = :2 AND index_type <> 'LOB'
			AND NOT EXISTS (SELECT 1 FROM all_constraints c WHERE c.owner = i.table_owner AND c.index_name = i.index_name) ORDER BY index_name`, owner, name)
		for _, r := range idx {
			if s, err := get("SELECT DBMS_METADATA.GET_DDL('INDEX', :1, :2) FROM DUAL", r[0], owner); err == nil {
				parts = append(parts, s)
			}
		}
		// Each dependent kind raises ORA-31608 when there is nothing to return.
		for _, dep := range []string{"COMMENT", "REF_CONSTRAINT", "TRIGGER"} {
			if s, err := get("SELECT DBMS_METADATA.GET_DEPENDENT_DDL(:1, :2, :3) FROM DUAL", dep, name, owner); err == nil {
				parts = append(parts, s)
			}
		}
	}
	ddl := strings.Join(parts, "\n\n") + "\n"
	if target != owner {
		ddl = strings.ReplaceAll(ddl, quoteIdent("oracle", owner)+".", quoteIdent("oracle", target)+".")
	}
	return ddl, nil
}

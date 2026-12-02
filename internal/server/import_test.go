package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

const importDoc = `{"big":9007199254740993,"dec":1.234567890123456789,"nested":{"big":9007199254740993,"list":[9007199254740993]},"nul":null,"empty":"","flag":true}`

func TestRecordsKeepsJSONNumberTokens(t *testing.T) {
	for _, format := range []string{"json", "ndjson"} {
		t.Run(format, func(t *testing.T) {
			src := importDoc
			if format == "json" {
				src = "[" + src + "]"
			}
			var got map[string]any
			if err := records(strings.NewReader(src), importSpec{Format: format}, func(rec map[string]any) error {
				got = rec
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			for k, want := range map[string]any{
				"big":   json.Number("9007199254740993"),
				"dec":   json.Number("1.234567890123456789"),
				"empty": "",
				"flag":  true,
			} {
				if got[k] != want {
					t.Errorf("%s: got %v (%T), want %v (%T)", k, got[k], got[k], want, want)
				}
			}
			if got["nul"] != nil {
				t.Errorf("nul: got %v, want nil", got["nul"])
			}
			nested, ok := got["nested"].(map[string]any)
			if !ok {
				t.Fatalf("nested: got %T, want map", got["nested"])
			}
			if nested["big"] != json.Number("9007199254740993") {
				t.Errorf("nested.big: got %v (%T)", nested["big"], nested["big"])
			}
			list, ok := nested["list"].([]any)
			if !ok || len(list) != 1 || list[0] != json.Number("9007199254740993") {
				t.Errorf("nested.list: got %v (%T)", nested["list"], nested["list"])
			}
			if raw, ok := got["$raw"].(json.RawMessage); !ok || !bytes.Equal(raw, []byte(importDoc)) {
				t.Errorf("$raw: lost source bytes")
			}
		})
	}
}

func TestRecordsCSVUnchanged(t *testing.T) {
	var got map[string]any
	spec := importSpec{Format: "csv", Header: true, EmptyNull: true}
	if err := records(strings.NewReader("a,b\n1,\n"), spec, func(rec map[string]any) error {
		got = rec
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if got["0"] != "1" || got["1"] != nil {
		t.Errorf("got %#v, want {0: \"1\", 1: nil}", got)
	}
}

func TestImportValue(t *testing.T) {
	cases := []struct {
		name string
		in   any
		want any
	}{
		{"big integer", json.Number("9007199254740993"), int64(9007199254740993)},
		{"negative integer", json.Number("-3"), int64(-3)},
		{"exact decimal token", json.Number("1.234567890123456789"), "1.234567890123456789"},
		{"beyond int64", json.Number("9223372036854775808"), "9223372036854775808"},
		{"exponent", json.Number("1e3"), "1e3"},
		{"nested object", map[string]any{"big": json.Number("9007199254740993")}, `{"big":9007199254740993}`},
		{"nested array", []any{json.Number("9007199254740993")}, `[9007199254740993]`},
		{"null", nil, nil},
		{"empty string", "", ""},
		{"bool", true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := importValue(tc.in); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("got %v (%T), want %v (%T)", got, got, tc.want, tc.want)
			}
		})
	}
}

func TestBSONNumber(t *testing.T) {
	cases := []struct {
		token   string
		want    any
		wantErr bool
	}{
		{"9007199254740993", int64(9007199254740993), false},
		{"-3", int64(-3), false},
		{"1.5", float64(1.5), false},
		{"0.1", float64(0.1), false},
		{"1.0", float64(1), false},
		{"1e3", float64(1000), false},
		{"1.234567890123456789", nil, true},
		{"9223372036854775808", nil, true},
		{"1e400", nil, true},
	}
	for _, tc := range cases {
		t.Run(tc.token, func(t *testing.T) {
			got, err := bsonNumber(json.Number(tc.token))
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr = %v", err, tc.wantErr)
			}
			if !tc.wantErr && !reflect.DeepEqual(got, tc.want) {
				t.Errorf("got %v (%T), want %v (%T)", got, got, tc.want, tc.want)
			}
		})
	}
}

func TestImportValueSQLiteRoundTrip(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE t (big INTEGER, dec TEXT, nested TEXT, nul TEXT, empty TEXT)`); err != nil {
		t.Fatal(err)
	}
	err = records(strings.NewReader("["+importDoc+"]"), importSpec{Format: "json"}, func(rec map[string]any) error {
		_, err := db.Exec(`INSERT INTO t VALUES (?, ?, ?, ?, ?)`,
			importValue(rec["big"]), importValue(rec["dec"]), importValue(rec["nested"]),
			importValue(rec["nul"]), importValue(rec["empty"]))
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	var big int64
	var dec, nested, empty string
	var nul any
	if err := db.QueryRow(`SELECT big, dec, nested, nul, empty FROM t`).Scan(&big, &dec, &nested, &nul, &empty); err != nil {
		t.Fatal(err)
	}
	if big != 9007199254740993 {
		t.Errorf("big: got %d, want 9007199254740993", big)
	}
	if dec != "1.234567890123456789" {
		t.Errorf("dec: got %q", dec)
	}
	if nested != `{"big":9007199254740993,"list":[9007199254740993]}` {
		t.Errorf("nested: got %q", nested)
	}
	if nul != nil || empty != "" {
		t.Errorf("nul = %v, empty = %q", nul, empty)
	}
}

// Package web embeds the built frontend (run "pnpm -C web build" first).
package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var dist embed.FS

// Dist is the built frontend.
func Dist() fs.FS {
	f, _ := fs.Sub(dist, "dist")
	return f
}

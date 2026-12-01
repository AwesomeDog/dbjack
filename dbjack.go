// Package dbjack serves the dbjack web database console as an http.Handler.
package dbjack

import (
	"net/http"

	"github.com/AwesomeDog/dbjack/internal/server"
	"github.com/AwesomeDog/dbjack/web"
)

// DataSource is one entry of datasources[]; URI is a native URI of the engine.
type DataSource struct {
	Name  string `yaml:"name"`
	URI   string `yaml:"uri"`
	Color string `yaml:"color"`
}

// Options configures the handler. It never reads config files, environment variables or flags.
type Options struct {
	BasePath    string
	DataSources []DataSource
}

// New validates the options and returns the console handler, to be mounted at BasePath.
// Logs go to slog.Default().
func New(o Options) (http.Handler, error) {
	base, err := server.NormalizeBasePath(o.BasePath)
	if err != nil {
		return nil, err
	}
	sources := make([]server.Source, len(o.DataSources))
	for i, d := range o.DataSources {
		sources[i] = server.Source{Name: d.Name, URI: d.URI, Color: d.Color, Origin: "Go library"}
	}
	return server.New(base, sources, web.Dist())
}

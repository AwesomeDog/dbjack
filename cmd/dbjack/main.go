// Command dbjack starts the web database console.
package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/AwesomeDog/dbjack"
	"github.com/AwesomeDog/dbjack/internal/server"
	"github.com/AwesomeDog/dbjack/web"
	"gopkg.in/yaml.v3"
)

var version = "dev"

type config struct {
	Listen      string              `yaml:"listen"`
	BasePath    string              `yaml:"base_path"`
	DataSources []dbjack.DataSource `yaml:"datasources"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "dbjack:", err)
		os.Exit(1)
	}
}

func run() error {
	fl := flag.NewFlagSet("dbjack", flag.ContinueOnError)
	cfgPath := fl.String("config", "", "config file path (env DBJACK_CONFIG)")
	listen := fl.String("listen", "", "listen address host:port (env DBJACK_LISTEN, default 127.0.0.1:1618)")
	basePath := fl.String("base-path", "", "base path (env DBJACK_BASE_PATH, default /)")
	showVersion := fl.Bool("version", false, "print version")
	fl.Usage = func() {
		fmt.Fprintln(os.Stderr, "usage: dbjack [options] [URI ...]")
		fl.PrintDefaults()
	}
	if err := fl.Parse(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *showVersion {
		fmt.Println("dbjack", version)
		return nil
	}

	logger, closeLog := openLog()
	defer closeLog()
	slog.SetDefault(logger)

	cfg, cfgFile, err := loadConfig(first(*cfgPath, os.Getenv("DBJACK_CONFIG")))
	if err != nil {
		return err
	}
	var sources []server.Source
	for _, d := range cfg.DataSources {
		sources = append(sources, server.Source{Name: d.Name, URI: d.URI, Color: d.Color, Origin: cfgFile})
	}
	// Scalars: command line > env > config file > default.
	cfg.Listen = first(*listen, os.Getenv("DBJACK_LISTEN"), cfg.Listen, "127.0.0.1:1618")
	cfg.BasePath = first(*basePath, os.Getenv("DBJACK_BASE_PATH"), cfg.BasePath, "/")

	// Data sources: config file, environment and command line are all added.
	var envNames []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if k == "DBJACK_DATASOURCE" || strings.HasPrefix(k, "DBJACK_DATASOURCE_") {
			envNames = append(envNames, k)
		}
	}
	sort.Strings(envNames)
	for _, k := range envNames {
		name := strings.ToLower(strings.ReplaceAll(strings.TrimPrefix(strings.TrimPrefix(k, "DBJACK_DATASOURCE"), "_"), "_", "-"))
		sources = append(sources, server.Source{Name: name, URI: os.Getenv(k), Origin: "env " + k})
	}
	for _, uri := range fl.Args() {
		sources = append(sources, server.Source{URI: uri, Origin: "command line"})
	}

	base, err := server.NormalizeBasePath(cfg.BasePath)
	if err != nil {
		return err
	}
	if _, _, err := net.SplitHostPort(cfg.Listen); err != nil {
		return fmt.Errorf("listen %q: %w", cfg.Listen, err)
	}
	h, err := server.New(base, sources, web.Dist())
	if err != nil {
		return err
	}
	for _, s := range sources {
		slog.Info("data source", "name", s.Name, "uri", server.Mask(s.URI), "source", s.Origin)
	}
	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	addr := "http://" + ln.Addr().String() + base + "/"
	fmt.Fprintln(os.Stderr, "dbjack listening on", addr)
	slog.Info("listening", "addr", addr, "datasources", len(sources))
	if tcp, ok := ln.Addr().(*net.TCPAddr); ok && tcp.IP.IsLoopback() {
		openBrowser(addr)
	}
	mux := http.NewServeMux()
	mux.Handle(base+"/", h)
	if base != "" {
		mux.Handle(base, http.RedirectHandler(base+"/", http.StatusFound))
	}
	return http.Serve(ln, mux)
}

// loadConfig: --config / DBJACK_CONFIG (must exist) → ./dbjack.yaml → $XDG_CONFIG_HOME/dbjack/config.yaml.
func loadConfig(explicit string) (config, string, error) {
	var cfg config
	candidates := []string{explicit}
	how := "--config / DBJACK_CONFIG"
	if explicit == "" {
		xdg := os.Getenv("XDG_CONFIG_HOME")
		if xdg == "" {
			home, _ := os.UserHomeDir()
			xdg = filepath.Join(home, ".config")
		}
		candidates = []string{"dbjack.yaml", filepath.Join(xdg, "dbjack", "config.yaml")}
	}
	for i, p := range candidates {
		b, err := os.ReadFile(p)
		if errors.Is(err, os.ErrNotExist) && explicit == "" {
			continue
		}
		if err != nil {
			return cfg, "", err
		}
		abs, _ := filepath.Abs(p)
		if explicit == "" {
			how = []string{"working directory", "XDG config"}[i]
		}
		dec := yaml.NewDecoder(bytes.NewReader(b))
		dec.KnownFields(true)
		if err := dec.Decode(&cfg); err != nil && !errors.Is(err, io.EOF) {
			return cfg, "", fmt.Errorf("%s: %w", abs, err)
		}
		fmt.Fprintf(os.Stderr, "dbjack: config %s (%s)\n", abs, how)
		slog.Info("config", "path", abs, "found_by", how)
		return cfg, abs, nil
	}
	slog.Info("config", "path", "", "found_by", "none (empty config)")
	return cfg, "", nil
}

// openLog writes to $XDG_STATE_HOME/dbjack/dbjack.log (default ~/.local/state/…).
func openLog() (*slog.Logger, func()) {
	dir := os.Getenv("XDG_STATE_HOME")
	if dir == "" {
		home, _ := os.UserHomeDir()
		dir = filepath.Join(home, ".local", "state")
	}
	dir = filepath.Join(dir, "dbjack")
	err := os.MkdirAll(dir, 0o755)
	if err == nil {
		var f *os.File
		f, err = os.OpenFile(filepath.Join(dir, "dbjack.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err == nil {
			return slog.New(slog.NewTextHandler(f, nil)), func() { f.Close() }
		}
	}
	fmt.Fprintf(os.Stderr, "dbjack: warning: logging disabled (%v)\n", err)
	return slog.New(slog.NewTextHandler(io.Discard, nil)), func() {}
}

func first(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aymanbagabas/go-pty"
	"github.com/coder/websocket"
)

// Terminal: each Terminal tab runs one shell on the dbjack host, attached to a
// pseudo-terminal and bridged over a WebSocket. Binary frames carry terminal bytes both ways;
// text frames from the browser carry {"cols","rows"} resizes. The shell is killed when the
// socket closes; when the shell exits the socket closes with reason "exit <code>".

type shell struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// detectShells lists the shells installed on this host and picks the default:
// $SHELL on Unix, Windows PowerShell on Windows (as DataGrip does).
func detectShells() (list []shell, def string) {
	list = []shell{} // JSON [] when the host has no shell (e.g. the distroless Docker image)
	add := func(name, path string) {
		if path != "" && !slices.ContainsFunc(list, func(s shell) bool { return s.Path == path }) {
			list = append(list, shell{name, path})
		}
	}
	look := func(file string) string { p, _ := exec.LookPath(file); return p }
	if runtime.GOOS == "windows" {
		add("PowerShell", look("powershell.exe"))
		add("PowerShell 7", look("pwsh.exe"))
		add("Command Prompt", look(os.Getenv("COMSPEC")))
		add("Command Prompt", look("cmd.exe"))
		add("Git Bash", look(filepath.Join(os.Getenv("ProgramFiles"), "Git", "bin", "bash.exe")))
		add("WSL", look("wsl.exe"))
	} else {
		add(filepath.Base(os.Getenv("SHELL")), look(os.Getenv("SHELL")))
		b, _ := os.ReadFile("/etc/shells")
		for _, l := range strings.Split(string(b), "\n") {
			if l = strings.TrimSpace(l); strings.HasPrefix(l, "/") {
				add(filepath.Base(l), look(l))
			}
		}
		add("sh", look("/bin/sh"))
	}
	if len(list) > 0 {
		def = list[0].Path
	}
	return list, def
}

func (s *server) handleShells(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"shells": s.shells, "default": s.defaultShell})
}

func (s *server) handleTerminal(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	path := q.Get("shell")
	if path == "" {
		path = s.defaultShell
	}
	if !slices.ContainsFunc(s.shells, func(x shell) bool { return x.Path == path }) {
		http.Error(w, "unknown shell", http.StatusBadRequest)
		return
	}
	// Accept rejects cross-origin pages, so another site can't open a shell through the browser.
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	c.SetReadLimit(1 << 20)
	status, reason := websocket.StatusInternalError, ""
	defer func() { c.Close(status, reason) }()
	fail := func(err error) { reason = err.Error(); reason = reason[:min(len(reason), 120)] }

	p, err := pty.New()
	if err != nil {
		fail(err)
		return
	}
	defer p.Close()
	if cols, rows := atoi(q.Get("cols")), atoi(q.Get("rows")); cols > 0 && rows > 0 {
		p.Resize(cols, rows)
	}
	// Canceling ctx kills the shell. Socket I/O uses its own context: canceling a
	// coder/websocket Read or Write context tears the socket down without a close frame.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bg := context.Background()
	cmd := p.CommandContext(ctx, path, shellArgs(path)...)
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if err := cmd.Start(); err != nil {
		fail(err)
		return
	}
	if u, ok := p.(pty.UnixPty); ok {
		u.Slave().Close() // only the shell holds the tty, so output ends when it exits
	}
	slog.Info("terminal started", "shell", path, "pid", cmd.Process.Pid, "remote", r.RemoteAddr)

	out := make(chan struct{})
	go func() { // shell → browser
		defer close(out)
		buf := make([]byte, 32<<10)
		for {
			n, err := p.Read(buf)
			if n > 0 && c.Write(bg, websocket.MessageBinary, buf[:n]) != nil {
				return
			}
			if err != nil {
				return
			}
		}
	}()
	go func() { // browser → shell; a closed socket kills the shell
		defer cancel()
		for {
			typ, b, err := c.Read(bg)
			if err != nil {
				return
			}
			if typ == websocket.MessageText {
				var sz struct{ Cols, Rows int }
				if json.Unmarshal(b, &sz) == nil && sz.Cols > 0 && sz.Rows > 0 {
					p.Resize(sz.Cols, sz.Rows)
				}
				continue
			}
			p.Write(b)
		}
	}()
	go func() { // keep idle sockets alive through proxies
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				c.Ping(bg)
			}
		}
	}()

	cmd.Wait()
	select { // let the last output through
	case <-out:
	case <-time.After(200 * time.Millisecond):
	}
	code := -1
	if cmd.ProcessState != nil {
		code = cmd.ProcessState.ExitCode()
	}
	slog.Info("terminal exited", "pid", cmd.Process.Pid, "code", code)
	status, reason = websocket.StatusNormalClosure, fmt.Sprintf("exit %d", code)
}

// shellArgs starts Unix-style shells as login shells, like DataGrip, so profile PATH applies.
func shellArgs(path string) []string {
	switch strings.TrimSuffix(strings.ToLower(filepath.Base(path)), ".exe") {
	case "bash", "zsh", "fish":
		return []string{"--login"}
	}
	return nil
}

func atoi(s string) int { n, _ := strconv.Atoi(s); return n }

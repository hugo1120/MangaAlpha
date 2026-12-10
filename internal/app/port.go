package app

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/xJogger/fake-komga-115/internal/diagnostics"
	"github.com/xJogger/fake-komga-115/internal/httpserver"
)

const (
	SettingListenPort       = "listen_port"
	DefaultListenPort       = 25600
	defaultOldPortDrainWait = 500 * time.Millisecond
)

var detectDockerEnvFn = defaultDetectDockerEnv

func defaultDetectDockerEnv() bool {
	if runtime.GOOS != "linux" {
		return false
	}
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return true
	}
	if strings.TrimSpace(os.Getenv("FK115_IN_DOCKER")) == "1" {
		return true
	}
	return false
}

// IsDockerEnv reports whether the current process is running inside a Docker container.
func IsDockerEnv() bool {
	return detectDockerEnvFn()
}

// ResolvePortManagedBy determines which external controller owns the HTTP listen port.
// Empty string means the port is editable in-app and persisted in SQLite settings.
func ResolvePortManagedBy(goos, loopbackToken string, inDocker, explicitCLIPort, hasEnvPort bool) string {
	if goos == "android" || strings.TrimSpace(loopbackToken) != "" {
		return "android"
	}
	if inDocker {
		return "docker"
	}
	if explicitCLIPort {
		return "cli"
	}
	if hasEnvPort {
		return "env"
	}
	return ""
}

func resolveAppPortManagedBy(options Options) string {
	if runtime.GOOS == "android" || strings.TrimSpace(options.LoopbackToken) != "" {
		return "android"
	}
	if managed := strings.TrimSpace(options.PortManagedBy); managed != "" {
		return managed
	}
	if detectDockerEnvFn() {
		return "docker"
	}
	return ""
}

type activeHTTPServer struct {
	srv        *http.Server
	cancelBase context.CancelFunc
	port       int
	addr       string
	done       chan struct{}
	retired    atomic.Bool
}

func newHTTPServer(addr string, handler http.Handler, baseCtx context.Context) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       2 * time.Minute,
		BaseContext: func(net.Listener) context.Context {
			return baseCtx
		},
	}
}

func (a *App) Port() int {
	a.srvMu.Lock()
	defer a.srvMu.Unlock()
	return a.port
}

func (a *App) PortManagedBy() string {
	return a.portManagedBy
}

func (a *App) serveHTTP(inst *activeHTTPServer, ln net.Listener) {
	defer close(inst.done)
	err := inst.srv.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		err = nil
	}
	if inst.retired.Load() {
		if err != nil {
			a.logger.Warn("retired HTTP server exited with error", "port", inst.port, "error", err)
		}
		return
	}
	a.srvMu.Lock()
	if inst.retired.Load() || a.activeSrv != inst {
		a.srvMu.Unlock()
		if err != nil {
			a.logger.Warn("superseded HTTP server exited with error", "port", inst.port, "error", err)
		}
		return
	}
	if !a.errChClosed && a.errCh != nil {
		a.errChClosed = true
		a.errCh <- err
		close(a.errCh)
	}
	a.srvMu.Unlock()
}

// SwitchPort atomically hot-swaps the active HTTP listener to newPort without
// disrupting the shared SSE hub or exiting the server process.
func (a *App) SwitchPort(ctx context.Context, newPort int) error {
	if a.portManagedBy != "" {
		return httpserver.ErrPortManaged
	}
	if newPort < 1024 || newPort > 65535 {
		return httpserver.ErrPortInvalid
	}

	a.srvMu.Lock()
	if a.shuttingDown {
		a.srvMu.Unlock()
		return httpserver.ErrServerShuttingDown
	}
	if a.activeSrv == nil {
		a.srvMu.Unlock()
		return errors.New("HTTP server is not started")
	}
	if newPort == a.port {
		a.srvMu.Unlock()
		return nil
	}

	targetAddr := net.JoinHostPort(a.host, strconv.Itoa(newPort))
	newLn, err := net.Listen("tcp", targetAddr)
	if err != nil {
		a.srvMu.Unlock()
		if isAddrInUse(err) {
			return fmt.Errorf("%w: %v", httpserver.ErrPortInUse, err)
		}
		return fmt.Errorf("listen on %s: %w", targetAddr, err)
	}

	persistCtx := ctx
	if persistCtx == nil {
		persistCtx = context.Background()
	}
	if err := a.store.SetSetting(persistCtx, SettingListenPort, strconv.Itoa(newPort)); err != nil {
		_ = newLn.Close()
		a.srvMu.Unlock()
		return fmt.Errorf("persist listen_port: %w", err)
	}

	boundAddr := newLn.Addr().String()
	newBaseCtx, newCancel := context.WithCancel(context.Background())
	newSrv := newHTTPServer(boundAddr, a.routes, newBaseCtx)
	newInst := &activeHTTPServer{
		srv:        newSrv,
		cancelBase: newCancel,
		port:       newPort,
		addr:       boundAddr,
		done:       make(chan struct{}),
	}

	oldInst := a.activeSrv
	oldPort := a.port
	oldInst.retired.Store(true)
	a.activeSrv = newInst
	a.server = newSrv
	a.port = newPort
	a.listenAddr.Store(boundAddr)
	a.drainingSrvs[oldInst] = struct{}{}
	a.httpSrv.SetRuntimePort(newPort)

	drainDelay := a.drainDelay
	if drainDelay < 0 {
		drainDelay = 0
	}
	onPortChanged := a.onPortChanged
	go a.serveHTTP(newInst, newLn)
	a.srvMu.Unlock()

	a.logger.Info("server listen port switched", "previous_port", oldPort, "port", newPort, "address", boundAddr)
	if a.diag != nil {
		a.diag.Record(diagnostics.Event{
			Level:     diagnostics.LevelInfo,
			Component: "app",
			Stage:     "startup",
			Action:    "port_switch",
			Detail:    "HTTP server hot-swapped listen port",
			Meta:      map[string]any{"port": newPort},
		})
	}
	if onPortChanged != nil {
		onPortChanged(newPort)
	}

	go a.drainRetiredServer(oldInst, drainDelay)
	return nil
}

func (a *App) drainRetiredServer(inst *activeHTTPServer, delay time.Duration) {
	defer a.removeDrainingServer(inst)
	if delay > 0 {
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-inst.done:
			timer.Stop()
			return
		case <-a.shutdownCh:
			timer.Stop()
		}
	}
	// Cancel only the retired listener's BaseContext so SSE/long-lived streams on
	// the old port exit promptly while leaving the shared SSE hub open for the new port.
	inst.cancelBase()
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := inst.srv.Shutdown(shutCtx); err != nil {
		_ = inst.srv.Close()
	}
	<-inst.done
}

func (a *App) removeDrainingServer(inst *activeHTTPServer) {
	a.srvMu.Lock()
	delete(a.drainingSrvs, inst)
	a.srvMu.Unlock()
}

func (a *App) signalShutdownCh() {
	a.shutdownChOnce.Do(func() {
		if a.shutdownCh != nil {
			close(a.shutdownCh)
		}
	})
}

func isAddrInUse(err error) bool {
	if err == nil {
		return false
	}
	const wsaAddressInUse = syscall.Errno(10048)
	if errors.Is(err, syscall.EADDRINUSE) || errors.Is(err, wsaAddressInUse) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "address already in use") ||
		strings.Contains(msg, "only one usage of each socket address")
}

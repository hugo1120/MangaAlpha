package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"time"

	"github.com/xJogger/fake-komga-115/internal/perfbench"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, "perfseed:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	var options perfbench.Options
	var runHTTP bool
	var rounds int
	var outJSON, outMD string
	flags := flag.NewFlagSet("perfseed", flag.ContinueOnError)
	flags.SetOutput(stderr)
	flags.StringVar(&options.Scale, "scale", "smoke", "fixture scale (smoke, medium, c1)")
	flags.Int64Var(&options.Seed, "seed", perfbench.DefaultSeed, "deterministic synthetic seed")
	flags.StringVar(&options.OutDir, "out-dir", "", "required new or empty fixture directory")
	flags.StringVar(&options.CacheDir, "cache-dir", "", "optional reusable fixture cache")
	flags.BoolVar(&options.Analyze, "analyze", false, "generate SQLite planner statistics")
	flags.StringVar(&options.WebDAVURL, "webdav-url", "", "optional loopback mock WebDAV base URL")
	flags.StringVar(&options.WebDAVUser, "webdav-user", "perfdav", "mock WebDAV username")
	flags.StringVar(&options.WebDAVPass, "webdav-pass", "perfdavpass", "mock WebDAV password")
	flags.BoolVar(&runHTTP, "run-http-bench", false, "measure the fixture in both SQLite planner states")
	flags.IntVar(&rounds, "http-rounds", 5, "HTTP measurement rounds per cache and planner state")
	flags.StringVar(&outJSON, "out-json", "", "JSON report path (default out-dir/http-bench.json, or - for stdout)")
	flags.StringVar(&outMD, "out-md", "", "Markdown report path (default out-dir/http-bench.md, or - for stdout)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return errors.New("unexpected positional arguments")
	}
	if runHTTP && rounds < 1 {
		return errors.New("--http-rounds must be positive")
	}
	if outJSON == "-" && outMD == "-" {
		return errors.New("only one HTTP report may use stdout")
	}
	start := time.Now()
	m, err := perfbench.Generate(ctx, options)
	if err != nil {
		return err
	}
	fmt.Fprintf(stderr, "Generated %s fixture in %s (%d visible series, %d books, %d duplicate Bangumi groups)\n",
		m.Scale, time.Since(start).Round(time.Millisecond), m.Counts.VisibleSeries, m.Counts.Books, m.Counts.DupBgmGroups)
	if !runHTTP {
		return nil
	}
	if outJSON == "" {
		outJSON = filepath.Join(options.OutDir, "http-bench.json")
	}
	if outMD == "" {
		outMD = filepath.Join(options.OutDir, "http-bench.md")
	}
	start = time.Now()
	report, benchErr := perfbench.RunHTTPBench(ctx, options.OutDir, rounds)
	jsonBytes, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return errors.Join(benchErr, err)
	}
	jsonErr := writeReport(stdout, outJSON, append(jsonBytes, '\n'))
	mdErr := writeReport(stdout, outMD, []byte(report.Markdown()))
	fmt.Fprintf(stderr, "Measured %d HTTP case states in %s\n", len(report.Results), time.Since(start).Round(time.Millisecond))
	return errors.Join(benchErr, jsonErr, mdErr)
}

func writeReport(stdout io.Writer, path string, data []byte) error {
	if path == "-" {
		_, err := stdout.Write(data)
		return err
	}
	// Exclusive creation also prevents a report path from clobbering a fixture artifact.
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	return errors.Join(err, f.Close())
}

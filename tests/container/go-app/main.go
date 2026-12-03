// A stand-in for a Laravel Go app's binary, for the container tests: the
// same commands and environment variables, and the same behaviour when
// it's told to stop, without the framework, so it builds in seconds.
//
//   - `app` serves HTTP on SERVER_HOST:SERVER_PORT: `/up`, `/env/<NAME>` (a
//     variable of the process), and `/views` (the embedded view).
//   - `app queue:work [...]` works "jobs" until SIGTERM, then finishes the
//     one it runs (3 seconds) and writes storage/app/queue-finished.
//   - `app schedule:work` writes storage/app/scheduler-ran.
//   - `app migrate --force` writes storage/app/migrated.
//   - `app marker` prints marker.
//   - `STUB_IGNORE_TERM=1` makes the server ignore SIGTERM, as a stuck process.
package main

import (
	"context"
	"embed"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"app/bootstrap"
)

//go:embed resources/views
var views embed.FS

// What `app marker` prints: the tests change it to check a rebuild.
const marker = "original"

func write(name, content string) {
	if err := os.WriteFile("storage/app/"+name, []byte(content), 0o644); err != nil {
		panic(err)
	}
}

func main() {
	args := os.Args[1:]
	command := ""
	if len(args) > 0 {
		command = args[0]
	}

	switch command {
	case "", "serve":
		serve()
	case "queue:work":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
		defer stop()
		fmt.Printf("Processing jobs from %q. Press Ctrl+C to stop.\n", args[1:])
		write("queue-started", strings.Join(args[1:], " "))
		<-ctx.Done()
		fmt.Println("Finishing the job in progress.")
		time.Sleep(3 * time.Second)
		write("queue-finished", "done")
	case "schedule:work":
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
		defer stop()
		fmt.Println("Running scheduled tasks every minute. Press Ctrl+C to stop.")
		write("scheduler-ran", "yes")
		<-ctx.Done()
	case "marker":
		fmt.Println(marker)
	case "migrate":
		fmt.Println("1 migration ran.")
		write("migrated", strings.Join(args[1:], " "))
	default:
		fmt.Fprintf(os.Stderr, "Command %q is not defined.\n", command)
		os.Exit(1)
	}
}

func serve() {
	if os.Getenv("STUB_IGNORE_TERM") == "1" {
		signal.Ignore(syscall.SIGTERM)
	}

	host := cmpOr(os.Getenv("SERVER_HOST"), "127.0.0.1")
	port := cmpOr(os.Getenv("SERVER_PORT"), "8000")
	mux := http.NewServeMux()
	mux.HandleFunc("/up", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "up") })
	mux.HandleFunc("/env/", func(w http.ResponseWriter, r *http.Request) {
		value, ok := os.LookupEnv(strings.TrimPrefix(r.URL.Path, "/env/"))
		if !ok {
			http.NotFound(w, r)
			return
		}
		fmt.Fprint(w, value)
	})
	mux.HandleFunc("/views", func(w http.ResponseWriter, r *http.Request) {
		content, _ := views.ReadFile("resources/views/app.html")
		fmt.Fprint(w, string(content)+bootstrap.Name)
	})

	server := &http.Server{Addr: host + ":" + port, Handler: mux}
	fmt.Printf("Server running at http://%s:%s. Press Ctrl+C to stop.\n", host, port)

	// signal.Notify would deliver SIGTERM again, so a stuck server doesn't ask for it.
	if os.Getenv("STUB_IGNORE_TERM") != "1" {
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
		defer stop()
		go func() {
			<-ctx.Done()
			shutdown, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_ = server.Shutdown(shutdown)
		}()
	}

	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		panic(err)
	}
}

func cmpOr(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

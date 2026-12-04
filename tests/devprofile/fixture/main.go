//go:build devprofiling && !production

package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"

	"github.com/Dev-Wonjoon/Asterodia/internal/devprofile"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func main() {
	session, err := devprofile.Prepare(os.Getenv("ASTERODIA_PROFILE_SESSION"))
	if err != nil {
		log.Fatal(err)
	}
	defer session.Close()
	app := application.New(application.Options{
		Name:    "Asterodia isolated capture test",
		Windows: application.WindowsOptions{WebviewUserDataPath: session.UserDataPath, AdditionalBrowserArgs: session.BrowserArgs},
		Assets: application.AssetOptions{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(`<!doctype html><title>Performance fixture</title><div id="sample">Local fixture</div><script>
function profileFixtureWork(){const started=performance.now();while(performance.now()-started<65){Math.sqrt(Math.random())}document.getElementById('sample').style.width=(100+Math.random()*100)+'px';}
setInterval(profileFixtureWork,200);
</script>`))
		})},
	})
	window := app.Window.NewWithOptions(application.WebviewWindowOptions{Title: "Performance fixture", Width: 640, Height: 480, URL: "/"})
	window.OnWindowEvent(events.Windows.WindowShow, func(_ *application.WindowEvent) {
		// Check the native window visibility, not only successful page loading.
		if !window.IsVisible() {
			return
		}
		data, err := json.Marshal(map[string]any{"visible": true, "pid": os.Getpid()})
		if err == nil {
			err = os.WriteFile(filepath.Join(os.Getenv("ASTERODIA_PROFILE_SESSION"), "window-visible.json"), data, 0600)
		}
		if err != nil {
			log.Printf("Cannot report fixture window visibility: %v", err)
		}
	})
	if err = app.Run(); err != nil {
		log.Fatal(err)
	}
}

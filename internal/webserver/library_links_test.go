package webserver

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPublicSummaryPreservesOriginalPlatformLink(t *testing.T) {
	const original = "https://youtu.be/Raw_ID?si=a%2fb+C&t=42#original"
	row := map[string]any{"id": int64(1), "requestUrl": original, "filepath": "private-path", "galleryFile": map[string]any{"id": int64(2), "filepath": "private-path", "sourceUrl": "private-file-source"}}
	public := publicSummary(row)
	if public["requestUrl"] != original {
		t.Fatalf("source link changed: %v", public["requestUrl"])
	}
	body, err := json.Marshal(public)
	if err != nil {
		t.Fatal(err)
	}
	for _, private := range []string{"private-path", "private-file-source", "filepath", "sourceUrl"} {
		if strings.Contains(string(body), private) {
			t.Fatalf("file metadata leaked: %s", body)
		}
	}
	if publicSummary(map[string]any{"requestUrl": nil})["requestUrl"] != nil {
		t.Fatal("a source link was invented for an item without one")
	}
}

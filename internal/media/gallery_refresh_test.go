package media

import "testing"

func TestGalleryRefreshBounds(t *testing.T) {
	service := NewService(nil)
	for _, request := range []ListRequest{
		{RefreshCount: 48, Limit: 24},
		{Gallery: true, RefreshCount: -1, Limit: 24},
		{Gallery: true, RefreshCount: 23, Limit: 24},
		{Gallery: true, RefreshCount: 10001, Limit: 24},
		{Gallery: true, RefreshCount: 48, Limit: 24, AnchorMediaID: 1},
		{Gallery: true, RefreshCount: 48, Limit: 24, Offset: -1},
		{Gallery: true, Limit: 201},
	} {
		result := service.List(t.Context(), request)
		if result.OK || result.Error.Code != "INVALID_ARGUMENT" {
			t.Fatalf("invalid refresh request accepted: %+v => %+v", request, result)
		}
	}
}

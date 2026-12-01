package httpserver

import (
	"database/sql"
	"errors"
	"html/template"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
)

var einkTemplate = template.Must(template.ParseFS(staticFiles, "static/eink/eink.html"))

type einkPageData struct {
	Mode     string
	UserID   string
	Redirect string
}

func (s *Server) serveHome(w http.ResponseWriter, r *http.Request) {
	id, query := requestDeviceID(r), r.URL.Query()
	if id != "" && query.Get("standard") != "1" {
		principal, _ := s.currentPrincipal(r)
		device, err := s.store.UserDeviceProfile(r.Context(), principal.UserID, id)
		if err != nil {
			s.renderWebError(w, err)
			return
		}
		if device != nil && device.IsEink {
			query.Set("standard", "1")
			s.renderEink(w, einkPageData{Mode: "redirect", UserID: principal.UserID, Redirect: "/?" + query.Encode()})
			return
		}
	}
	s.serveSPA(w, r)
}

func (s *Server) serveLogin(w http.ResponseWriter, r *http.Request) {
	target := sanitizeRedirectTarget(r.URL.Query().Get("redirect"))
	if target == "/eink" || strings.HasPrefix(target, "/eink/") || strings.HasPrefix(target, "/eink?") {
		s.renderEink(w, einkPageData{Mode: "login", Redirect: target})
		return
	}
	s.serveSPA(w, r)
}

func (s *Server) einkRoutes(r chi.Router) {
	r.Get("/", s.serveEink)
	r.Get("/libraries", s.serveEink)
	r.Get("/libraries/{libraryID}", s.serveEink)
	r.Get("/collections", s.serveEink)
	r.Get("/collections/{collectionID}", s.serveEink)
	r.Get("/readlists", s.serveEink)
	r.Get("/readlists/{readListID}", s.serveEink)
	r.Get("/history", s.serveEink)
	r.Get("/series/{seriesID}", s.serveEink)
	r.Get("/assets/eink.css", s.serveEinkCSS)
	r.Get("/assets/eink.js", s.serveEinkJS)
}

func (s *Server) serveEink(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var err error
	switch {
	case chi.URLParam(r, "libraryID") != "":
		if !s.store.IsLibraryAccessible(ctx, chi.URLParam(r, "libraryID")) {
			err = sql.ErrNoRows
		}
	case chi.URLParam(r, "collectionID") != "":
		_, err = s.store.CollectionByID(ctx, chi.URLParam(r, "collectionID"))
	case chi.URLParam(r, "readListID") != "":
		_, err = s.store.ReadListByID(ctx, chi.URLParam(r, "readListID"))
	case chi.URLParam(r, "seriesID") != "":
		_, err = s.store.SeriesByID(ctx, chi.URLParam(r, "seriesID"))
	}
	if errors.Is(err, sql.ErrNoRows) {
		s.renderNotFound(w)
		return
	}
	if err != nil {
		s.renderWebError(w, err)
		return
	}
	principal, _ := s.currentPrincipal(r)
	s.renderEink(w, einkPageData{Mode: "browse", UserID: principal.UserID, Redirect: r.URL.RequestURI()})
}

func (s *Server) renderEink(w http.ResponseWriter, data einkPageData) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	if err := einkTemplate.ExecuteTemplate(w, "eink.html", data); err != nil {
		s.logger.Error("render e-ink shell", "error", err)
	}
}

func (s *Server) serveEinkCSS(w http.ResponseWriter, r *http.Request) {
	serveEinkAsset(w, r, "eink.css")
}

func (s *Server) serveEinkJS(w http.ResponseWriter, r *http.Request) {
	serveEinkAsset(w, r, "eink.js")
}

func serveEinkAsset(w http.ResponseWriter, r *http.Request, name string) {
	data, err := staticFiles.ReadFile("static/eink/" + name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	setStaticContentType(w, name)
	w.Header().Set("Cache-Control", "no-cache")
	_, _ = w.Write(data)
}

package database

const fileFavoriteDDL = `
CREATE TABLE file_favorite (
    file_id INTEGER PRIMARY KEY REFERENCES media_file(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);
`

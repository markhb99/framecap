//! The capture library: every screenshot is stored as files on disk plus a
//! row in a local SQLite database with full-text search over the window
//! title, app name and the text recognised in the image (OCR).

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

pub struct Library {
    conn: Connection,
    root: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureMeta {
    pub id: String,
    pub created_at: i64,
    pub width: u32,
    pub height: u32,
    pub source_app: String,
    pub source_title: String,
    pub has_edits: bool,
    pub has_ocr: bool,
    /// The image to show: the edited version if there is one, else the original.
    pub image_path: String,
    pub thumb_path: String,
    /// Videos: the length in milliseconds and the MP4 file. The image is a
    /// still from the video, used for the thumbnail and text search.
    pub duration_ms: i64,
    pub video_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrJob {
    pub id: String,
    pub path: String,
}

pub struct NewCapture<'a> {
    pub id: &'a str,
    pub created_at: i64,
    pub width: u32,
    pub height: u32,
    pub source_app: &'a str,
    pub source_title: &'a str,
    pub duration_ms: i64,
}

impl Library {
    pub fn open(root: &Path) -> rusqlite::Result<Self> {
        fs::create_dir_all(root.join("captures")).ok();
        fs::create_dir_all(root.join("thumbs")).ok();
        let conn = Connection::open(root.join("library.db"))?;
        Self::migrate(&conn)?;
        Ok(Self {
            conn,
            root: root.to_path_buf(),
        })
    }

    #[cfg(test)]
    pub fn open_in_memory(root: &Path) -> rusqlite::Result<Self> {
        fs::create_dir_all(root.join("captures")).ok();
        fs::create_dir_all(root.join("thumbs")).ok();
        let conn = Connection::open_in_memory()?;
        Self::migrate(&conn)?;
        Ok(Self {
            conn,
            root: root.to_path_buf(),
        })
    }

    fn migrate(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS captures (
                 id TEXT PRIMARY KEY,
                 created_at INTEGER NOT NULL,
                 width INTEGER NOT NULL,
                 height INTEGER NOT NULL,
                 source_app TEXT NOT NULL DEFAULT '',
                 source_title TEXT NOT NULL DEFAULT '',
                 ocr_text TEXT,
                 has_edits INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS captures_created ON captures(created_at DESC);
             CREATE VIRTUAL TABLE IF NOT EXISTS captures_fts USING fts5(
                 id UNINDEXED, source_app, source_title, ocr_text,
                 tokenize = 'unicode61 remove_diacritics 2'
             );",
        )?;
        let has_duration = conn
            .prepare("SELECT 1 FROM pragma_table_info('captures') WHERE name = 'duration_ms'")?
            .exists([])?;
        if !has_duration {
            conn.execute_batch("ALTER TABLE captures ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0;")?;
        }
        let has_transcript = conn
            .prepare("SELECT 1 FROM pragma_table_info('captures') WHERE name = 'transcript'")?
            .exists([])?;
        if !has_transcript {
            conn.execute_batch("ALTER TABLE captures ADD COLUMN transcript TEXT NOT NULL DEFAULT '';")?;
        }
        Ok(())
    }

    pub fn original_path(&self, id: &str) -> PathBuf {
        self.root.join("captures").join(format!("{id}.png"))
    }
    pub fn edited_path(&self, id: &str) -> PathBuf {
        self.root.join("captures").join(format!("{id}.edited.png"))
    }
    pub fn annotations_path(&self, id: &str) -> PathBuf {
        self.root.join("captures").join(format!("{id}.json"))
    }
    pub fn video_path(&self, id: &str) -> PathBuf {
        self.root.join("captures").join(format!("{id}.mp4"))
    }
    /// A video's transcript with timestamps, as the editor saved it.
    pub fn transcript_path(&self, id: &str) -> PathBuf {
        self.root.join("captures").join(format!("{id}.transcript.json"))
    }
    pub fn thumb_path(&self, id: &str) -> PathBuf {
        self.root.join("thumbs").join(format!("{id}.jpg"))
    }

    pub fn insert(&self, c: &NewCapture) -> rusqlite::Result<()> {
        self.conn.execute(
            "INSERT INTO captures (id, created_at, width, height, source_app, source_title, duration_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![c.id, c.created_at, c.width, c.height, c.source_app, c.source_title, c.duration_ms],
        )?;
        self.conn.execute(
            "INSERT INTO captures_fts (id, source_app, source_title, ocr_text) VALUES (?1, ?2, ?3, '')",
            params![c.id, c.source_app, c.source_title],
        )?;
        Ok(())
    }

    pub fn set_ocr_text(&self, id: &str, text: &str) -> rusqlite::Result<()> {
        self.conn
            .execute("UPDATE captures SET ocr_text = ?2 WHERE id = ?1", params![id, text])?;
        self.refresh_search_text(id)
    }

    /// Keeps what a video says searchable along with the text on screen.
    pub fn set_transcript(&self, id: &str, text: &str) -> rusqlite::Result<()> {
        self.conn
            .execute("UPDATE captures SET transcript = ?2 WHERE id = ?1", params![id, text])?;
        self.refresh_search_text(id)
    }

    fn refresh_search_text(&self, id: &str) -> rusqlite::Result<()> {
        self.conn.execute(
            "UPDATE captures_fts SET ocr_text = (SELECT trim(coalesce(ocr_text, '') || char(10) || transcript) FROM captures WHERE id = ?1) WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn set_has_edits(&self, id: &str, has: bool) -> rusqlite::Result<()> {
        self.conn.execute(
            "UPDATE captures SET has_edits = ?2 WHERE id = ?1",
            params![id, has as i64],
        )?;
        Ok(())
    }

    pub fn set_duration(&self, id: &str, duration_ms: i64) -> rusqlite::Result<()> {
        self.conn.execute(
            "UPDATE captures SET duration_ms = ?2 WHERE id = ?1",
            params![id, duration_ms],
        )?;
        Ok(())
    }

    pub fn exists(&self, id: &str) -> rusqlite::Result<bool> {
        Ok(self
            .conn
            .query_row("SELECT 1 FROM captures WHERE id = ?1", params![id], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn get(&self, id: &str) -> rusqlite::Result<Option<CaptureMeta>> {
        self.conn
            .query_row(
                "SELECT id, created_at, width, height, source_app, source_title, has_edits, ocr_text IS NOT NULL, duration_ms
                 FROM captures WHERE id = ?1",
                params![id],
                |r| self.row_to_meta(r),
            )
            .optional()
    }

    /// Lists captures, newest first. A non-empty query searches the window
    /// title, app name and recognised text, matching word prefixes.
    pub fn list(&self, query: Option<&str>, limit: u32) -> rusqlite::Result<Vec<CaptureMeta>> {
        let fts = query.map(to_fts_query).filter(|q| !q.is_empty());
        let mut out = Vec::new();
        match fts {
            Some(q) => {
                let mut stmt = self.conn.prepare(
                    "SELECT c.id, c.created_at, c.width, c.height, c.source_app, c.source_title, c.has_edits, c.ocr_text IS NOT NULL, c.duration_ms
                     FROM captures_fts f JOIN captures c ON c.id = f.id
                     WHERE captures_fts MATCH ?1
                     ORDER BY c.created_at DESC LIMIT ?2",
                )?;
                let rows = stmt.query_map(params![q, limit], |r| self.row_to_meta(r))?;
                for r in rows {
                    out.push(r?);
                }
            }
            None => {
                let mut stmt = self.conn.prepare(
                    "SELECT id, created_at, width, height, source_app, source_title, has_edits, ocr_text IS NOT NULL, duration_ms
                     FROM captures ORDER BY created_at DESC LIMIT ?1",
                )?;
                let rows = stmt.query_map(params![limit], |r| self.row_to_meta(r))?;
                for r in rows {
                    out.push(r?);
                }
            }
        }
        Ok(out)
    }

    /// Search by description: every word (or one of its synonyms) must
    /// match, within the dates and kinds asked for. When no capture has all
    /// the words, captures with any of them are shown, best match first.
    pub fn search(&self, f: &SearchFilter, limit: u32) -> rusqlite::Result<Vec<CaptureMeta>> {
        let groups: Vec<String> = f
            .words
            .iter()
            .map(|g| {
                let alts: Vec<String> = g.iter().map(|w| to_fts_query(w)).filter(|q| !q.is_empty()).collect();
                if alts.len() > 1 { format!("({})", alts.join(" OR ")) } else { alts.join("") }
            })
            .filter(|q| !q.is_empty())
            .collect();
        let mut conds = vec!["1 = 1".to_string()];
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        if let Some(from) = f.from {
            args.push(from.into());
            conds.push(format!("c.created_at >= ?{}", args.len()));
        }
        if let Some(to) = f.to {
            args.push(to.into());
            conds.push(format!("c.created_at < ?{}", args.len()));
        }
        match f.video {
            Some(true) => conds.push("c.duration_ms > 0".into()),
            Some(false) => conds.push("c.duration_ms = 0".into()),
            None => {}
        }
        if f.edited == Some(true) {
            conds.push("c.has_edits = 1".into());
        }
        let cols = "c.id, c.created_at, c.width, c.height, c.source_app, c.source_title, c.has_edits, c.ocr_text IS NOT NULL, c.duration_ms";
        let run = |fts: Option<String>, ranked: bool| -> rusqlite::Result<Vec<CaptureMeta>> {
            let mut a = args.clone();
            let mut where_ = conds.join(" AND ");
            let sql = match fts {
                Some(q) => {
                    a.push(q.into());
                    where_ += &format!(" AND captures_fts MATCH ?{}", a.len());
                    let order = if ranked { "bm25(captures_fts), c.created_at DESC" } else { "c.created_at DESC" };
                    format!("SELECT {cols} FROM captures_fts JOIN captures c ON c.id = captures_fts.id WHERE {where_} ORDER BY {order}")
                }
                None => format!("SELECT {cols} FROM captures c WHERE {where_} ORDER BY c.created_at DESC"),
            };
            a.push((limit as i64).into());
            let sql = format!("{sql} LIMIT ?{}", a.len());
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(a), |r| self.row_to_meta(r))?;
            rows.collect()
        };
        if groups.is_empty() {
            return run(None, false);
        }
        let all = run(Some(groups.join(" ")), false)?;
        if !all.is_empty() || groups.len() == 1 {
            return Ok(all);
        }
        run(Some(groups.join(" OR ")), true)
    }

    pub fn pending_ocr(&self, limit: u32) -> rusqlite::Result<Vec<OcrJob>> {
        let mut stmt = self.conn.prepare(
            "SELECT id FROM captures WHERE ocr_text IS NULL ORDER BY created_at DESC LIMIT ?1",
        )?;
        let ids = stmt.query_map(params![limit], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for id in ids {
            let id = id?;
            let path = self.original_path(&id).to_string_lossy().into_owned();
            out.push(OcrJob { id, path });
        }
        Ok(out)
    }

    pub fn delete(&self, id: &str) -> rusqlite::Result<()> {
        self.conn.execute("DELETE FROM captures WHERE id = ?1", params![id])?;
        self.conn
            .execute("DELETE FROM captures_fts WHERE id = ?1", params![id])?;
        for p in [
            self.original_path(id),
            self.edited_path(id),
            self.annotations_path(id),
            self.thumb_path(id),
            self.video_path(id),
            self.transcript_path(id),
        ] {
            let _ = fs::remove_file(p);
        }
        Ok(())
    }

    fn row_to_meta(&self, r: &rusqlite::Row) -> rusqlite::Result<CaptureMeta> {
        let id: String = r.get(0)?;
        let has_edits: bool = r.get::<_, i64>(6)? != 0;
        let image = if has_edits {
            self.edited_path(&id)
        } else {
            self.original_path(&id)
        };
        let duration_ms: i64 = r.get(8)?;
        let video_path = (duration_ms > 0).then(|| self.video_path(&id).to_string_lossy().into_owned());
        Ok(CaptureMeta {
            duration_ms,
            video_path,
            created_at: r.get(1)?,
            width: r.get(2)?,
            height: r.get(3)?,
            source_app: r.get(4)?,
            source_title: r.get(5)?,
            has_edits,
            has_ocr: r.get::<_, i64>(7)? != 0,
            image_path: image.to_string_lossy().into_owned(),
            thumb_path: self.thumb_path(&id).to_string_lossy().into_owned(),
            id,
        })
    }
}

/// What "search by description" asks for; see `src/describe.ts`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchFilter {
    pub words: Vec<Vec<String>>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub video: Option<bool>,
    pub edited: Option<bool>,
}

/// Turns what the person typed into a safe FTS5 query: every word must match,
/// each as a prefix, so "inv err" finds "Invoice error".
pub fn to_fts_query(input: &str) -> String {
    input
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| format!("\"{}\"*", w.to_lowercase()))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib() -> (Library, PathBuf) {
        let dir = std::env::temp_dir().join(format!("framecap-test-{}", uuid::Uuid::new_v4()));
        (Library::open_in_memory(&dir).unwrap(), dir)
    }

    #[test]
    fn fts_query_is_sanitised() {
        assert_eq!(to_fts_query("Inv err"), "\"inv\"* \"err\"*");
        assert_eq!(to_fts_query("  \"); DROP --"), "\"drop\"*");
        assert_eq!(to_fts_query("***"), "");
    }

    #[test]
    fn searches_by_description() {
        let (lib, _dir) = lib();
        let rows = [
            ("a", 1_000, "Chrome", "Billing", "Your bill for March is ready", 0),
            ("b", 2_000, "Outlook", "Inbox", "Invoice 1042 from Acme", 0),
            ("c", 3_000, "Zoom", "Meeting", "Invoice review call", 9_000),
            ("d", 4_000, "Excel", "Budget", "totals and numbers", 0),
        ];
        for (id, at, app, title, text, dur) in rows {
            lib.insert(&NewCapture { id, created_at: at, width: 10, height: 10, source_app: app, source_title: title, duration_ms: dur }).unwrap();
            lib.set_ocr_text(id, text).unwrap();
        }
        let ids = |f: SearchFilter| lib.search(&f, 50).unwrap().into_iter().map(|c| c.id).collect::<Vec<_>>();
        let invoice = vec!["invoice".to_string(), "bill".to_string()];
        assert_eq!(ids(SearchFilter { words: vec![invoice.clone()], ..Default::default() }), ["c", "b", "a"]);
        assert_eq!(ids(SearchFilter { words: vec![invoice.clone()], from: Some(1_500), to: Some(2_500), ..Default::default() }), ["b"]);
        assert_eq!(ids(SearchFilter { words: vec![invoice.clone()], video: Some(true), ..Default::default() }), ["c"]);
        assert_eq!(ids(SearchFilter { from: Some(3_500), ..Default::default() }), ["d"]);
        // No capture has both words, so the closest ones are shown.
        let loose = ids(SearchFilter { words: vec![vec!["acme".into()], vec!["budget".into()]], ..Default::default() });
        assert_eq!(loose.len(), 2);
        assert!(ids(SearchFilter { words: vec![vec!["zebra".into()]], ..Default::default() }).is_empty());
        // What a video says is searchable too, and survives new OCR text.
        lib.set_transcript("c", "today we look at the zebra crossing").unwrap();
        lib.set_ocr_text("c", "Invoice review call").unwrap();
        assert_eq!(ids(SearchFilter { words: vec![vec!["zebra".into()]], ..Default::default() }), ["c"]);
        assert_eq!(ids(SearchFilter { words: vec![invoice.clone()], video: Some(true), ..Default::default() }), ["c"]);
    }

    #[test]
    fn insert_search_and_delete() {
        let (lib, _dir) = lib();
        for (i, (app, title)) in [("Chrome", "Invoice #42"), ("Slack", "general")].iter().enumerate() {
            lib.insert(&NewCapture {
                id: &format!("id{i}"),
                created_at: i as i64,
                width: 10,
                height: 10,
                source_app: app,
                source_title: title,
                duration_ms: if i == 1 { 5000 } else { 0 },
            })
            .unwrap();
        }
        assert_eq!(lib.list(None, 10).unwrap().len(), 2);
        let video = lib.get("id1").unwrap().unwrap();
        assert_eq!(video.duration_ms, 5000);
        assert!(video.video_path.unwrap().ends_with("id1.mp4"));
        assert!(lib.get("id0").unwrap().unwrap().video_path.is_none());
        assert_eq!(lib.list(Some("invo"), 10).unwrap()[0].id, "id0");
        assert_eq!(lib.pending_ocr(10).unwrap().len(), 2);

        lib.set_ocr_text("id1", "Payment failed: card declined").unwrap();
        let hits = lib.list(Some("card decl"), 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "id1");
        assert!(hits[0].has_ocr);
        assert_eq!(lib.pending_ocr(10).unwrap().len(), 1);

        lib.set_has_edits("id1", true).unwrap();
        assert!(lib.get("id1").unwrap().unwrap().image_path.ends_with("id1.edited.png"));

        lib.delete("id1").unwrap();
        assert!(!lib.exists("id1").unwrap());
        assert!(lib.list(Some("card"), 10).unwrap().is_empty());
    }
}

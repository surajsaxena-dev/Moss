//! The place and the size of the window. Moss opens where you left it, when
//! that place is still on a screen. Otherwise it opens in the middle of the
//! main screen, 1280 × 800 points (or the screen, when it is smaller).
//!
//! All numbers are in points (logical pixels), as in the old Electron app, so a
//! `window.json` of that app still fits.

use serde::{Deserialize, Serialize};
use std::path::Path;

pub const DEFAULT_WIDTH: f64 = 1280.0;
pub const DEFAULT_HEIGHT: f64 = 800.0;
pub const MIN_WIDTH: f64 = 820.0;
pub const MIN_HEIGHT: f64 = 540.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A rect and whether the window was zoomed (maximized).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Placed {
    #[serde(flatten)]
    pub rect: Rect,
    #[serde(default)]
    pub maximized: bool,
}

/// True when at least 120 × 80 points of the rect are on one of the screens.
pub fn on_screen(r: &Rect, areas: &[Rect]) -> bool {
    areas.iter().any(|a| {
        let w = (r.x + r.width).min(a.x + a.width) - r.x.max(a.x);
        let h = (r.y + r.height).min(a.y + a.height) - r.y.max(a.y);
        w >= 120.0 && h >= 80.0
    })
}

/// The rect for the window: the saved one when it is still on a screen, or a
/// rect in the middle of the main screen.
pub fn fit(saved: Option<Placed>, areas: &[Rect], main: &Rect) -> Placed {
    if let Some(s) = saved {
        let r = Rect {
            x: s.rect.x.round(),
            y: s.rect.y.round(),
            width: s.rect.width.round().max(MIN_WIDTH),
            height: s.rect.height.round().max(MIN_HEIGHT),
        };
        if [r.x, r.y, r.width, r.height].iter().all(|n| n.is_finite()) && on_screen(&r, areas) {
            return Placed { rect: r, maximized: s.maximized };
        }
    }
    let width = DEFAULT_WIDTH.min(main.width);
    let height = DEFAULT_HEIGHT.min(main.height);
    Placed {
        rect: Rect {
            x: (main.x + (main.width - width) / 2.0).round(),
            y: (main.y + (main.height - height) / 2.0).round(),
            width,
            height,
        },
        maximized: false,
    }
}

/// The saved place, or None when there is none, or when the file is not ours.
pub fn load(file: &Path) -> Option<Placed> {
    let bytes = std::fs::read(file).ok()?;
    let placed: Placed = serde_json::from_slice(&bytes).ok()?;
    let r = placed.rect;
    [r.x, r.y, r.width, r.height].iter().all(|n| n.is_finite()).then_some(placed)
}

/// Write the place. A temporary file and a rename keep the file whole.
pub fn save(file: &Path, placed: &Placed) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    let mut out = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    out.write_all(&serde_json::to_vec(placed).map_err(std::io::Error::other)?)?;
    out.write_all(b"\n")?;
    drop(out);
    std::fs::rename(tmp, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: Rect = Rect { x: 0.0, y: 25.0, width: 1728.0, height: 1055.0 };
    const SIDE: Rect = Rect { x: 1728.0, y: 0.0, width: 1920.0, height: 1080.0 };

    fn placed(x: f64, y: f64, w: f64, h: f64, maximized: bool) -> Placed {
        Placed { rect: Rect { x, y, width: w, height: h }, maximized }
    }

    #[test]
    fn no_saved_place_centers_on_the_main_screen() {
        let p = fit(None, &[MAIN], &MAIN);
        assert_eq!(p.rect, Rect { x: 224.0, y: 153.0, width: 1280.0, height: 800.0 });
        assert!(!p.maximized);
    }

    #[test]
    fn a_small_screen_gets_a_smaller_window() {
        let small = Rect { x: 0.0, y: 0.0, width: 1024.0, height: 700.0 };
        let p = fit(None, &[small], &small);
        assert_eq!((p.rect.width, p.rect.height), (1024.0, 700.0));
    }

    #[test]
    fn a_saved_place_on_a_screen_is_kept_with_its_zoom() {
        let p = fit(Some(placed(100.4, 80.6, 1000.0, 700.0, true)), &[MAIN], &MAIN);
        assert_eq!(p.rect, Rect { x: 100.0, y: 81.0, width: 1000.0, height: 700.0 });
        assert!(p.maximized);
    }

    #[test]
    fn a_saved_place_on_a_screen_that_is_gone_falls_back() {
        // The second screen was unplugged.
        let p = fit(Some(placed(2000.0, 100.0, 1000.0, 700.0, false)), &[MAIN], &MAIN);
        assert_eq!(p.rect.x, 224.0);
        // A window that hangs out of the screen by almost all of it is not on the screen.
        let p = fit(Some(placed(1700.0, 100.0, 1000.0, 700.0, false)), &[MAIN], &MAIN);
        assert_eq!(p.rect.x, 224.0);
        // The same place is fine while the second screen is there.
        let p = fit(Some(placed(1700.0, 100.0, 1000.0, 700.0, false)), &[MAIN, SIDE], &MAIN);
        assert_eq!(p.rect.x, 1700.0);
    }

    #[test]
    fn a_saved_size_never_goes_under_the_minimum() {
        let p = fit(Some(placed(100.0, 100.0, 300.0, 200.0, false)), &[MAIN], &MAIN);
        assert_eq!((p.rect.width, p.rect.height), (MIN_WIDTH, MIN_HEIGHT));
    }

    #[test]
    fn numbers_that_are_not_numbers_fall_back() {
        let p = fit(Some(placed(f64::NAN, 100.0, 900.0, 600.0, false)), &[MAIN], &MAIN);
        assert_eq!(p.rect.x, 224.0);
    }

    #[test]
    fn save_and_load_round_trip_and_read_the_old_format() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sub").join("window.json");
        assert!(load(&file).is_none());
        let value = placed(10.0, 20.0, 900.0, 600.0, true);
        save(&file, &value).unwrap();
        assert_eq!(load(&file), Some(value));
        // The file of the Electron app: the same four numbers and "maximized".
        std::fs::write(&file, r#"{"x":5,"y":6,"width":1000,"height":700,"maximized":false}"#).unwrap();
        assert_eq!(load(&file), Some(placed(5.0, 6.0, 1000.0, 700.0, false)));
        std::fs::write(&file, "not json").unwrap();
        assert!(load(&file).is_none());
    }
}

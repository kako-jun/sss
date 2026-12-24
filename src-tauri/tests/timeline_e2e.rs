//! #183: サムネイル列用の `get_timeline` / `jump_to_timeline` をコマンド層で確かめる。

use std::path::PathBuf;
use std::sync::Mutex;

use sss_lib::cache_worker::CacheWorker;
use sss_lib::commands::image::{
    get_next_image, get_timeline, jump_to_timeline, ImageNavigationResult,
};
use sss_lib::commands::AppState;
use sss_lib::database::Database;
use sss_lib::ignore::RuleType;
use sss_lib::playlist::Playlist;
use tauri::async_runtime::block_on;
use tauri::Manager;

fn setup(tag: &str, n: usize) -> (PathBuf, tauri::App<tauri::test::MockRuntime>) {
    let dir = std::env::temp_dir().join(format!("sss_timeline_{tag}_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let root = dir.join("photos");
    let cache = dir.join("cache");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&cache).unwrap();
    let images = (0..n)
        .map(|i| {
            let p = root.join(format!("{i}.jpg"));
            std::fs::write(&p, b"fixture").unwrap();
            p.to_string_lossy().to_string()
        })
        .collect();
    let app = tauri::test::mock_app();
    app.manage(AppState {
        db: Mutex::new(Database::new(cache.join("sss.db")).unwrap()),
        playlist: Mutex::new(Some(Playlist::new(images))),
        directory_path: Mutex::new(Some(root)),
        cache_dir: cache.clone(),
        cache_worker: CacheWorker::spawn(cache),
        _keep_awake: None,
        scan_in_progress: std::sync::atomic::AtomicBool::new(false),
        last_incremented_display: Mutex::new(None),
    });
    (dir, app)
}

fn count(app: &tauri::App<tauri::test::MockRuntime>, path: &str) -> i32 {
    let state = app.state::<AppState>();
    let db = state.db.lock().unwrap();
    db.get_image_stats(path).unwrap().0
}

#[test]
fn jumping_ahead_counts_once_and_the_cycle_stays_fair() {
    let (dir, app) = setup("jump", 8);
    let state = app.state::<AppState>();
    block_on(get_next_image(state.clone())).unwrap();
    let window = block_on(get_timeline(Some(0), 100, state.clone())).unwrap();
    assert_eq!((window.total, window.current), (8, Some(0)));
    let target = window.items[5].path.clone();

    let result = block_on(jump_to_timeline(5, target.clone(), state.clone())).unwrap();
    assert!(matches!(result, ImageNavigationResult::Found(ref i) if i.path == target));
    assert_eq!(count(&app, &target), 1);

    // 履歴へ戻っても加算しない
    let first = window.items[0].path.clone();
    block_on(jump_to_timeline(0, first.clone(), state.clone())).unwrap();
    assert_eq!(count(&app, &first), 1);

    // 古い指定（実在するパスだが位置が違う）は NoHistory で何も変えない
    let before = block_on(get_timeline(Some(0), 100, state.clone())).unwrap();
    let stale = block_on(jump_to_timeline(3, target.clone(), state.clone())).unwrap();
    assert!(
        matches!(stale, ImageNavigationResult::NoHistory),
        "{stale:?}"
    );
    let after = block_on(get_timeline(Some(0), 100, state.clone())).unwrap();
    assert_eq!(before.current, after.current);
    assert_eq!(count(&app, &target), 1);

    // 一巡の終わりまで進めると全件ちょうど1回
    for _ in 0..7 {
        block_on(get_next_image(state.clone())).unwrap();
    }
    for item in &window.items {
        assert_eq!(count(&app, &item.path), 1, "{}", item.path);
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn window_is_bounded_and_marks_excluded_items() {
    let (dir, app) = setup("window", 300);
    let state = app.state::<AppState>();
    let all = block_on(get_timeline(None, 100_000, state.clone())).unwrap();
    assert_eq!(all.total, 300);
    assert_eq!(all.items.len(), 200);
    let victim = all.items[2].path.clone();
    state
        .db
        .lock()
        .unwrap()
        .add_ignore_rule(&globset::escape(&victim), RuleType::Glob)
        .unwrap();
    let window = block_on(get_timeline(Some(0), 5, state.clone())).unwrap();
    let excluded: Vec<bool> = window.items.iter().map(|i| i.excluded).collect();
    assert_eq!(excluded, [false, false, true, false, false]);
    let _ = std::fs::remove_dir_all(dir);
}

//! The number of files that Moss may keep open.
//!
//! An app that starts from the Finder gets a soft limit of 256 open files. The
//! file watcher of Enigma (FSEvents through `notify`) then handles only about
//! 21 projects, and the terminals, the language servers and git need
//! descriptors too. So Moss raises the soft limit at its start, up to the hard
//! limit but not over 10240 (the most that macOS gives one process). The
//! programs that Moss starts inherit the limit.

/// The soft limit that Moss asks for, at most.
pub const WANTED: libc::rlim_t = 10240;

/// The soft limit to ask for: `wanted` or the hard limit, whichever is smaller. None when the
/// soft limit is high enough already.
pub fn target(soft: libc::rlim_t, hard: libc::rlim_t, wanted: libc::rlim_t) -> Option<libc::rlim_t> {
    let goal = hard.min(wanted);
    (goal > soft).then_some(goal)
}

/// Raise the soft limit of open files. A start that cannot raise it carries on.
pub fn raise_open_files() {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: `limit` is a valid rlimit that lives through the call.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        tracing::warn!("the limit of open files is not known");
        return;
    }
    let old = limit.rlim_cur;
    let Some(goal) = target(old, limit.rlim_max, WANTED) else {
        tracing::info!(old, new = old, "the limit of open files is high enough");
        return;
    };
    limit.rlim_cur = goal;
    // SAFETY: as above.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
        tracing::warn!(old, wanted = goal, "the limit of open files was not raised");
        return;
    }
    tracing::info!(old, new = goal, "the limit of open files is raised");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_goal_is_the_smaller_of_wanted_and_hard() {
        assert_eq!(target(256, libc::rlim_t::MAX, 10240), Some(10240));
        assert_eq!(target(256, 4096, 10240), Some(4096));
        assert_eq!(target(256, 10240, 10240), Some(10240));
        // Nothing to do when the soft limit is there already.
        assert_eq!(target(10240, libc::rlim_t::MAX, 10240), None);
        assert_eq!(target(20000, libc::rlim_t::MAX, 10240), None);
        assert_eq!(target(4096, 4096, 10240), None);
    }

    #[test]
    fn raising_the_limit_of_this_process_works_and_can_repeat() {
        let before = {
            let mut l = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
            assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut l) }, 0);
            l
        };
        raise_open_files();
        raise_open_files();
        let mut after = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut after) }, 0);
        let goal = before.rlim_max.min(WANTED);
        assert!(after.rlim_cur >= before.rlim_cur.max(goal), "soft limit {}", after.rlim_cur);
        assert_eq!(after.rlim_max, before.rlim_max);
    }
}

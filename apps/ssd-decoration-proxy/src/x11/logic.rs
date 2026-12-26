//! Pure X11 decoration policy: Motif hints, crash-recovery backup, and
//! eligibility/state transitions. No X server access lives here.

pub(crate) const MOTIF_PROPERTY: &str = "_MOTIF_WM_HINTS";
pub(crate) const TAG_PROPERTY: &str = "_NET_WM_WINDOW_TAG";
/// Private backup property on the client window: 8 CARDINAL words
/// (magic, version, presence, 5 Motif words). The presence word keeps
/// "no _MOTIF_WM_HINTS" distinct from "present with zero words".
pub(crate) const ORIG_MOTIF_PROPERTY: &str = "_WINDOW_TWEAKS_ORIG_MOTIF";
pub(crate) const TAG_SSD: &str = "ssd-frame:ssd";

pub(crate) const MIN_WIDTH: u32 = 120;
pub(crate) const MIN_HEIGHT: u32 = 80;

pub(crate) const MWM_HINTS_DECORATIONS: u32 = 1 << 1;

/// Reserved flag bit used only in helper-forced hints so they cannot equal a
/// client-authored CSD value such as `[MWM_HINTS_DECORATIONS, 0, 0, 0, 0]`.
///
/// Mutter's `reload_mwm_hints()` in `src/x11/window-props.c` only tests
/// `MWM_HINTS_FUNCTIONS` (1 << 0) and `MWM_HINTS_DECORATIONS` (1 << 1);
/// `src/x11/xprops.h` defines only those low four flag bits, and
/// `frame_sync_motif_wm_hints()` in `src/frames/meta-frame.c` only tests
/// `MWM_HINTS_FUNCTIONS`. This high bit is therefore ignored.
pub(crate) const MWM_HINTS_FORCED_MARKER: u32 = 1 << 31;

const BACKUP_MAGIC: u32 = 0x5754_4d46; // "WTMF"
const BACKUP_VERSION: u32 = 1;
const BACKUP_LEN: usize = 8;
const MAX_TRANSIENT_DEPTH: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MotifHints([u32; 5]);

impl MotifHints {
    pub(crate) fn from_words(words: &[u32]) -> Option<Self> {
        let words: [u32; 5] = words.try_into().ok()?;
        Some(Self(words))
    }

    pub(crate) fn words(self) -> [u32; 5] {
        self.0
    }

    /// `mwm_decorated` is false only when the decorations flag is set and the
    /// decorations word is zero. Border-only (and every other nonzero value)
    /// keeps Mutter's server-side frame.
    pub(crate) fn requests_no_decorations(self) -> bool {
        self.0[0] & MWM_HINTS_DECORATIONS != 0 && self.0[2] == 0
    }

    pub(crate) fn forced_no_decorations(self) -> Self {
        let mut words = self.0;
        words[0] |= MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER;
        words[2] = 0;
        Self(words)
    }

    pub(crate) fn has_forced_marker(self) -> bool {
        self.0[0] & MWM_HINTS_FORCED_MARKER != 0
    }

    fn forced_absent() -> Self {
        Self([MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER, 0, 0, 0, 0])
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct OriginalMotif {
    pub(crate) hints: Option<MotifHints>,
}

impl OriginalMotif {
    pub(crate) fn absent() -> Self {
        Self { hints: None }
    }

    pub(crate) fn forced_hints(self) -> MotifHints {
        self.hints
            .map(MotifHints::forced_no_decorations)
            .unwrap_or_else(MotifHints::forced_absent)
    }

    pub(crate) fn encode(self) -> [u32; BACKUP_LEN] {
        let mut words = [0; BACKUP_LEN];
        words[0] = BACKUP_MAGIC;
        words[1] = BACKUP_VERSION;
        words[2] = self.hints.is_some() as u32;
        if let Some(hints) = self.hints {
            words[3..].copy_from_slice(&hints.words());
        }
        words
    }

    pub(crate) fn decode(words: &[u32]) -> Option<Self> {
        if words.len() != BACKUP_LEN || words[0] != BACKUP_MAGIC || words[1] != BACKUP_VERSION {
            return None;
        }
        match words[2] {
            0 if words[3..].iter().all(|&word| word == 0) => Some(Self::absent()),
            1 => Some(Self {
                hints: Some(MotifHints([
                    words[3], words[4], words[5], words[6], words[7],
                ])),
            }),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowType {
    Normal,
    Dialog,
    ModalDialog,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NetWmWindowType {
    Normal,
    Dialog,
    Ineligible,
}

/// Mirrors Mutter's `reload_net_wm_window_type` / `recalc_window_type`:
/// the first recognized atom wins; an absent list falls back to dialog when
/// a transient parent exists, otherwise normal; only dialogs become modal.
pub(crate) fn resolve_window_type(
    recognized: &[NetWmWindowType],
    has_transient_for: bool,
    modal: bool,
) -> WindowType {
    let base = match recognized.first() {
        Some(NetWmWindowType::Normal) => WindowType::Normal,
        Some(NetWmWindowType::Dialog) => WindowType::Dialog,
        Some(NetWmWindowType::Ineligible) => WindowType::Other,
        None if has_transient_for => WindowType::Dialog,
        None => WindowType::Normal,
    };
    if base == WindowType::Dialog && modal {
        WindowType::ModalDialog
    } else {
        base
    }
}

/// Mutter writes `_NET_WM_STATE_SKIP_TASKBAR` on transient dialogs itself (and
/// ignores application skip-taskbar hints on dialog types in
/// `meta_window_recalc_skip_features`), so a resolving transient parent
/// overrides that state for dialog types. Normal windows honor the hint, a
/// parentless dialog's explicit hint is treated as client intent and stays
/// skipped, and non-decorated window types remain skipped.
pub(crate) fn is_skip_taskbar(
    window_type: WindowType,
    has_transient_for: bool,
    state_skip_taskbar: bool,
) -> bool {
    match window_type {
        WindowType::Normal => state_skip_taskbar,
        WindowType::Dialog | WindowType::ModalDialog => state_skip_taskbar && !has_transient_for,
        WindowType::Other => true,
    }
}

/// Returns false when a transient chain loops back to `window`, revisits a
/// window, or exceeds `MAX_TRANSIENT_DEPTH`.
pub(crate) fn transient_chain_valid(
    window: u32,
    target: u32,
    root: u32,
    mut read_parent: impl FnMut(u32) -> Result<Option<u32>, String>,
) -> Result<bool, String> {
    if target == 0 || target == root || target == window {
        return Ok(false);
    }
    let mut visited = [0u32; MAX_TRANSIENT_DEPTH];
    let mut current = target;
    for visited_len in 0..MAX_TRANSIENT_DEPTH {
        if current == 0 || current == root {
            return Ok(true);
        }
        if current == window || visited[..visited_len].contains(&current) {
            return Ok(false);
        }
        visited[visited_len] = current;
        let Some(parent) = read_parent(current)? else {
            return Ok(true);
        };
        current = parent;
    }
    Ok(false)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WindowSnapshot {
    pub(crate) window_type: WindowType,
    pub(crate) has_transient_for: bool,
    pub(crate) transient_target: Option<u32>,
    pub(crate) state_skip_taskbar: bool,
    pub(crate) motif: Option<MotifHints>,
    pub(crate) tag_is_ssd: bool,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ManageState {
    Unmanaged,
    TakenOver(OriginalMotif),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Transition {
    Ignore,
    Keep,
    Acquire(OriginalMotif),
    Update(OriginalMotif),
    Release(OriginalMotif),
}

pub(crate) fn decide(snapshot: WindowSnapshot, state: ManageState) -> Transition {
    let client_intent = match state {
        ManageState::Unmanaged => snapshot.motif,
        ManageState::TakenOver(original) => {
            if snapshot.motif.is_some_and(MotifHints::has_forced_marker) {
                original.hints
            } else {
                snapshot.motif
            }
        }
    };
    let eligible = matches!(
        snapshot.window_type,
        WindowType::Normal | WindowType::Dialog | WindowType::ModalDialog
    ) && !is_skip_taskbar(
        snapshot.window_type,
        snapshot.has_transient_for,
        snapshot.state_skip_taskbar,
    ) && !client_intent.is_some_and(MotifHints::requests_no_decorations);

    match state {
        ManageState::Unmanaged => {
            if !eligible || snapshot.width < MIN_WIDTH || snapshot.height < MIN_HEIGHT {
                return Transition::Ignore;
            }
            Transition::Acquire(OriginalMotif {
                hints: client_intent,
            })
        }
        ManageState::TakenOver(original) => {
            if !eligible {
                return Transition::Release(OriginalMotif {
                    hints: client_intent,
                });
            }
            if client_intent == original.hints {
                if snapshot.motif == Some(original.forced_hints()) && snapshot.tag_is_ssd {
                    Transition::Keep
                } else {
                    Transition::Update(original)
                }
            } else {
                Transition::Update(OriginalMotif {
                    hints: client_intent,
                })
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Op {
    SetBackup(OriginalMotif),
    DeleteBackup,
    SetMotif(MotifHints),
    DeleteMotif,
    SetTag,
    DeleteTag,
}

pub(crate) fn acquire_ops(original: OriginalMotif) -> [Op; 3] {
    [
        Op::SetBackup(original),
        Op::SetMotif(original.forced_hints()),
        Op::SetTag,
    ]
}

pub(crate) fn update_ops(
    old: OriginalMotif,
    new: OriginalMotif,
    current_motif: Option<MotifHints>,
    current_tag_is_ssd: bool,
) -> Vec<Op> {
    let mut ops = Vec::with_capacity(3);
    if new != old {
        ops.push(Op::SetBackup(new));
    }
    let forced = new.forced_hints();
    if current_motif != Some(forced) {
        ops.push(Op::SetMotif(forced));
    }
    if !current_tag_is_ssd {
        ops.push(Op::SetTag);
    }
    ops
}

pub(crate) fn release_ops(original: OriginalMotif) -> [Op; 3] {
    let restore = match original.hints {
        Some(hints) => Op::SetMotif(hints),
        None => Op::DeleteMotif,
    };
    [Op::DeleteTag, restore, Op::DeleteBackup]
}

/// Restores a backed-up window without overwriting a client-authored Motif
/// value written while the helper was not managing it. Only helper-forced
/// hints (marked with `MWM_HINTS_FORCED_MARKER`) restore the backup; any
/// unmarked value is the client's current intent.
pub(crate) fn restore_ops(original: OriginalMotif, current: Option<MotifHints>) -> [Op; 3] {
    let helper_forced =
        current.is_some_and(|hints| hints == original.forced_hints() || hints.has_forced_marker());
    let intent = if helper_forced {
        original
    } else {
        OriginalMotif { hints: current }
    };
    release_ops(intent)
}

/// Cleans up a malformed backup. The tag and backup always go; the Motif
/// hints are only deleted when they still carry the helper's forced marker,
/// otherwise a client-authored value is preserved.
pub(crate) fn invalid_backup_cleanup_ops(current: Option<MotifHints>) -> Vec<Op> {
    let mut ops = Vec::with_capacity(3);
    ops.push(Op::DeleteTag);
    if current.is_some_and(MotifHints::has_forced_marker) {
        ops.push(Op::DeleteMotif);
    }
    ops.push(Op::DeleteBackup);
    ops
}

#[cfg(test)]
mod tests {
    use super::*;

    const MWM_DECOR_BORDER: u32 = 1 << 1;

    fn decorated_hints() -> MotifHints {
        MotifHints([1, 0b1011, 0b111, 2, 3])
    }

    fn window_snapshot(window_type: WindowType) -> WindowSnapshot {
        WindowSnapshot {
            window_type,
            has_transient_for: false,
            transient_target: None,
            state_skip_taskbar: false,
            motif: Some(decorated_hints()),
            tag_is_ssd: false,
            width: 120,
            height: 80,
        }
    }

    #[test]
    fn motif_hints_require_exactly_five_words() {
        assert_eq!(MotifHints::from_words(&[]), None);
        assert_eq!(MotifHints::from_words(&[1, 2, 3, 4]), None);
        assert!(MotifHints::from_words(&[1, 2, 3, 4, 5]).is_some());
        assert_eq!(MotifHints::from_words(&[1, 2, 3, 4, 5, 6]), None);
    }

    #[test]
    fn forced_hints_preserve_functions_and_other_words() {
        let hints = MotifHints([1, 0b1011, 0b111, 2, 3]);
        let forced = hints.forced_no_decorations();
        assert_eq!(
            forced.words()[0],
            1 | MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER
        );
        assert_eq!(forced.words()[1], 0b1011);
        assert_eq!(forced.words()[2], 0);
        assert_eq!(forced.words()[3], 2);
        assert_eq!(forced.words()[4], 3);
        assert!(forced.requests_no_decorations());
    }

    #[test]
    fn forced_marker_is_ignored_by_mutter_flag_reader() {
        let hints = MotifHints([1, 0b1011, 0b111, 2, 3]);
        let forced = hints.forced_no_decorations();
        let mut mutter_words = forced.words();
        mutter_words[0] &= !MWM_HINTS_FORCED_MARKER;
        assert!(forced.requests_no_decorations());
        assert_eq!(mutter_words[0], hints.words()[0] | MWM_HINTS_DECORATIONS);
        assert_eq!(forced.words()[1], hints.words()[1]);
        assert_eq!(forced.words()[2], 0);
        assert_eq!(forced.words()[3], hints.words()[3]);
        assert_eq!(forced.words()[4], hints.words()[4]);
    }

    #[test]
    fn decoration_intent_zero_nonzero_and_absent() {
        let no_decor = MotifHints([MWM_HINTS_DECORATIONS, 0, 0, 0, 0]);
        let border_only = MotifHints([MWM_HINTS_DECORATIONS, 0, MWM_DECOR_BORDER, 0, 0]);
        let full = MotifHints([MWM_HINTS_DECORATIONS, 0, 0b111, 0, 0]);
        let flag_unset = MotifHints([0, 0, 0, 0, 0]);

        assert!(no_decor.requests_no_decorations());
        assert!(!border_only.requests_no_decorations());
        assert_eq!(border_only.words()[2], MWM_DECOR_BORDER);
        assert_eq!(
            border_only.forced_no_decorations().words()[2],
            0,
            "border-only is a decorated SSD window and is forced frameless"
        );
        assert!(!full.requests_no_decorations());
        assert!(!flag_unset.requests_no_decorations());
        assert!(
            OriginalMotif::absent()
                .forced_hints()
                .requests_no_decorations()
        );
        assert_ne!(
            OriginalMotif::absent().forced_hints(),
            MotifHints([MWM_HINTS_DECORATIONS, 0, 0, 0, 0])
        );
        assert_eq!(OriginalMotif::absent().hints, None);
    }

    #[test]
    fn backup_round_trips_present_and_absent() {
        let present = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        assert_eq!(OriginalMotif::decode(&present.encode()), Some(present));
        assert_eq!(
            OriginalMotif::decode(&OriginalMotif::absent().encode()),
            Some(OriginalMotif::absent())
        );
        assert_ne!(present.encode(), OriginalMotif::absent().encode());

        let mut bad = present.encode();
        bad[0] ^= 1;
        assert_eq!(OriginalMotif::decode(&bad), None);
        let mut bad = present.encode();
        bad[1] += 1;
        assert_eq!(OriginalMotif::decode(&bad), None);
        let mut bad = OriginalMotif::absent().encode();
        bad[2] = 2;
        assert_eq!(OriginalMotif::decode(&bad), None);
        assert_eq!(OriginalMotif::decode(&present.encode()[..7]), None);
    }

    #[test]
    fn window_type_resolution_matches_mutter_precedence() {
        assert_eq!(resolve_window_type(&[], false, false), WindowType::Normal);
        assert_eq!(resolve_window_type(&[], true, false), WindowType::Dialog);
        assert_eq!(
            resolve_window_type(&[], true, true),
            WindowType::ModalDialog
        );
        assert_eq!(
            resolve_window_type(&[NetWmWindowType::Dialog], false, true),
            WindowType::ModalDialog
        );
        assert_eq!(
            resolve_window_type(&[NetWmWindowType::Normal], false, true),
            WindowType::Normal
        );
        assert_eq!(
            resolve_window_type(
                &[NetWmWindowType::Ineligible, NetWmWindowType::Normal],
                false,
                false
            ),
            WindowType::Other
        );
        assert_eq!(
            resolve_window_type(&[NetWmWindowType::Dialog], true, false),
            WindowType::Dialog
        );
    }

    #[test]
    fn skip_taskbar_honors_explicit_hints_except_resolving_transient_dialogs() {
        assert!(is_skip_taskbar(WindowType::Normal, false, true));
        assert!(!is_skip_taskbar(WindowType::Normal, true, false));
        assert!(!is_skip_taskbar(WindowType::Dialog, true, false));
        assert!(!is_skip_taskbar(WindowType::ModalDialog, true, false));
        // Mutter marks transient dialogs skip-taskbar itself; the resolving
        // parent still makes them eligible.
        assert!(!is_skip_taskbar(WindowType::Dialog, true, true));
        assert!(!is_skip_taskbar(WindowType::ModalDialog, true, true));
        // A parentless dialog's skip hint is client intent under the documented
        // contract (Mutter ignores application skip hints on dialog types).
        assert!(is_skip_taskbar(WindowType::Dialog, false, true));
        assert!(is_skip_taskbar(WindowType::ModalDialog, false, true));
        assert!(is_skip_taskbar(WindowType::Other, false, false));
    }

    #[test]
    fn transient_cycle_is_rejected() {
        assert_eq!(
            transient_chain_valid(1, 2, 0, |window| match window {
                2 => Ok(Some(3)),
                3 => Ok(Some(2)),
                _ => Ok(None),
            }),
            Ok(false)
        );
        assert_eq!(
            transient_chain_valid(1, 2, 0, |window| match window {
                2 => Ok(Some(3)),
                3 => Ok(Some(1)),
                _ => Ok(None),
            }),
            Ok(false)
        );
        assert_eq!(
            transient_chain_valid(1, 2, 0, |window| match window {
                2 => Ok(Some(3)),
                3 => Ok(None),
                _ => Ok(None),
            }),
            Ok(true)
        );
        assert_eq!(
            transient_chain_valid(1, 2, 0, |window| Ok(Some(window + 1))),
            Ok(false)
        );
    }

    #[test]
    fn acquire_requires_type_size_and_decoration_intent() {
        let eligible = window_snapshot(WindowType::Normal);
        assert_eq!(
            decide(eligible, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: Some(decorated_hints())
            })
        );

        let mut absent = eligible;
        absent.motif = None;
        assert_eq!(
            decide(absent, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif::absent())
        );

        let mut border_only = eligible;
        border_only.motif = Some(MotifHints([
            MWM_HINTS_DECORATIONS,
            0,
            MWM_DECOR_BORDER,
            0,
            0,
        ]));
        assert_eq!(
            decide(border_only, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: border_only.motif
            })
        );

        let mut csd = eligible;
        csd.motif = Some(MotifHints([MWM_HINTS_DECORATIONS, 0, 0, 0, 0]));
        assert_eq!(decide(csd, ManageState::Unmanaged), Transition::Ignore);

        let mut small = eligible;
        small.width = 119;
        assert_eq!(decide(small, ManageState::Unmanaged), Transition::Ignore);
        let mut short = eligible;
        short.height = 79;
        assert_eq!(decide(short, ManageState::Unmanaged), Transition::Ignore);

        let mut skip = eligible;
        skip.state_skip_taskbar = true;
        assert_eq!(decide(skip, ManageState::Unmanaged), Transition::Ignore);

        let mut transient_dialog = window_snapshot(WindowType::Dialog);
        transient_dialog.has_transient_for = true;
        assert_eq!(
            decide(transient_dialog, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: Some(decorated_hints())
            })
        );

        let mut transient_modal = window_snapshot(WindowType::ModalDialog);
        transient_modal.has_transient_for = true;
        assert_eq!(
            decide(transient_modal, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: Some(decorated_hints())
            })
        );

        let mut transient_normal = window_snapshot(WindowType::Normal);
        transient_normal.has_transient_for = true;
        assert_eq!(
            decide(transient_normal, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: Some(decorated_hints())
            })
        );

        let mut transient_skip_dialog = window_snapshot(WindowType::Dialog);
        transient_skip_dialog.has_transient_for = true;
        transient_skip_dialog.state_skip_taskbar = true;
        assert_eq!(
            decide(transient_skip_dialog, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: Some(decorated_hints())
            })
        );

        let mut transient_skip_modal = window_snapshot(WindowType::ModalDialog);
        transient_skip_modal.has_transient_for = true;
        transient_skip_modal.state_skip_taskbar = true;
        assert_eq!(
            decide(transient_skip_modal, ManageState::Unmanaged),
            Transition::Acquire(OriginalMotif {
                hints: Some(decorated_hints())
            })
        );

        let mut skipped_dialog = window_snapshot(WindowType::Dialog);
        skipped_dialog.state_skip_taskbar = true;
        assert_eq!(
            decide(skipped_dialog, ManageState::Unmanaged),
            Transition::Ignore
        );

        let mut skipped_modal = window_snapshot(WindowType::ModalDialog);
        skipped_modal.state_skip_taskbar = true;
        assert_eq!(
            decide(skipped_modal, ManageState::Unmanaged),
            Transition::Ignore
        );

        assert_eq!(
            decide(window_snapshot(WindowType::Other), ManageState::Unmanaged),
            Transition::Ignore
        );
    }

    #[test]
    fn client_csd_hints_are_never_acquired() {
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = Some(MotifHints([MWM_HINTS_DECORATIONS, 0, 0, 0, 0]));
        assert_eq!(decide(snapshot, ManageState::Unmanaged), Transition::Ignore);
    }

    #[test]
    fn absent_original_keeps_marked_forced_value_but_releases_bare_client_csd() {
        let original = OriginalMotif::absent();
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = Some(original.forced_hints());
        snapshot.tag_is_ssd = true;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Keep
        );

        let client_csd = Some(MotifHints([MWM_HINTS_DECORATIONS, 0, 0, 0, 0]));
        snapshot.motif = client_csd;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Release(OriginalMotif { hints: client_csd })
        );
    }

    #[test]
    fn forced_marker_never_leaks_into_restored_hints() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let forced = original.forced_hints();
        assert_ne!(forced, decorated_hints());
        assert_ne!(forced.words()[0] & MWM_HINTS_FORCED_MARKER, 0);
        assert_eq!(
            release_ops(original),
            [
                Op::DeleteTag,
                Op::SetMotif(decorated_hints()),
                Op::DeleteBackup,
            ]
        );
        assert_eq!(OriginalMotif::decode(&original.encode()), Some(original));
        assert_eq!(
            release_ops(OriginalMotif::absent()),
            [Op::DeleteTag, Op::DeleteMotif, Op::DeleteBackup]
        );
    }

    #[test]
    fn taken_over_window_is_kept_when_it_shrinks() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let mut shrunk = window_snapshot(WindowType::Normal);
        shrunk.width = 40;
        shrunk.height = 30;
        shrunk.motif = Some(original.forced_hints());
        shrunk.tag_is_ssd = true;
        assert_eq!(
            decide(shrunk, ManageState::TakenOver(original)),
            Transition::Keep
        );
        assert_eq!(
            acquire_ops(original)[1],
            Op::SetMotif(original.forced_hints())
        );
    }

    #[test]
    fn forced_value_is_not_mistaken_for_client_csd() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = Some(original.forced_hints());
        snapshot.tag_is_ssd = true;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Keep
        );
    }

    #[test]
    fn marked_hint_different_from_forced_value_is_helper_forced() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.tag_is_ssd = true;

        let marked_csd = MotifHints([MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER, 0, 0, 0, 0]);
        snapshot.motif = Some(marked_csd);
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Update(original),
            "a marked CSD hint must stay helper-forced instead of releasing"
        );

        let marked_decorated = MotifHints([
            MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER,
            0,
            MWM_DECOR_BORDER,
            0,
            0,
        ]);
        snapshot.motif = Some(marked_decorated);
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Update(original),
            "a marked decorated hint must not be stored as client intent"
        );

        let absent = OriginalMotif::absent();
        snapshot.tag_is_ssd = false;
        snapshot.motif = Some(MotifHints([
            MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER,
            1,
            0,
            0,
            0,
        ]));
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(absent)),
            Transition::Update(absent),
            "marked-but-stale hints with no tag reassert instead of releasing"
        );
    }

    #[test]
    fn client_csd_change_releases_with_client_intent() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let csd = Some(MotifHints([MWM_HINTS_DECORATIONS, 0, 0, 0, 0]));
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = csd;
        snapshot.tag_is_ssd = true;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Release(OriginalMotif { hints: csd })
        );
    }

    #[test]
    fn client_change_while_taken_over_updates_original_and_reasserts() {
        let original = OriginalMotif {
            hints: Some(MotifHints([1, 0b1, 0b111, 0, 0])),
        };
        let new_hints = MotifHints([1, 0b1111, 0b111, 0, 0]);
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = Some(new_hints);
        snapshot.tag_is_ssd = true;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Update(OriginalMotif {
                hints: Some(new_hints)
            })
        );

        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = Some(original.forced_hints());
        snapshot.tag_is_ssd = false;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Update(original)
        );
        assert_eq!(
            update_ops(original, original, snapshot.motif, false),
            vec![Op::SetTag]
        );
    }

    #[test]
    fn eligibility_loss_releases_taken_over_window() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let mut snapshot = window_snapshot(WindowType::Normal);
        snapshot.motif = Some(original.forced_hints());
        snapshot.tag_is_ssd = true;
        snapshot.state_skip_taskbar = true;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Release(original)
        );

        snapshot.state_skip_taskbar = false;
        snapshot.window_type = WindowType::Other;
        assert_eq!(
            decide(snapshot, ManageState::TakenOver(original)),
            Transition::Release(original)
        );
    }

    #[test]
    fn invalid_backup_cleanup_only_deletes_forced_marker_hints() {
        let forced = OriginalMotif::absent().forced_hints();
        let unmarked = decorated_hints();
        assert_eq!(
            invalid_backup_cleanup_ops(Some(forced)),
            vec![Op::DeleteTag, Op::DeleteMotif, Op::DeleteBackup]
        );
        assert_eq!(
            invalid_backup_cleanup_ops(Some(unmarked)),
            vec![Op::DeleteTag, Op::DeleteBackup]
        );
        assert_eq!(
            invalid_backup_cleanup_ops(None),
            vec![Op::DeleteTag, Op::DeleteBackup]
        );
    }

    #[test]
    fn restore_preserves_client_intent_unless_hints_are_helper_forced() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        let forced = original.forced_hints();
        assert_eq!(restore_ops(original, Some(forced)), release_ops(original));
        assert_eq!(
            restore_ops(original, Some(OriginalMotif::absent().forced_hints())),
            release_ops(original),
            "any helper marker means the helper forced the current value"
        );

        let client_change = MotifHints([1, 0b1, 0b111, 0, 0]);
        assert_eq!(
            restore_ops(original, Some(client_change)),
            release_ops(OriginalMotif {
                hints: Some(client_change)
            })
        );
        assert_eq!(
            restore_ops(original, None),
            release_ops(OriginalMotif::absent())
        );

        let absent_original = OriginalMotif::absent();
        assert_eq!(
            restore_ops(absent_original, Some(absent_original.forced_hints())),
            release_ops(absent_original)
        );
        assert_eq!(
            restore_ops(absent_original, Some(client_change)),
            release_ops(OriginalMotif {
                hints: Some(client_change)
            })
        );
        assert_eq!(
            restore_ops(absent_original, None),
            release_ops(absent_original)
        );
    }

    #[test]
    fn acquire_and_release_operations_keep_required_order() {
        let original = OriginalMotif {
            hints: Some(decorated_hints()),
        };
        assert_eq!(
            acquire_ops(original),
            [
                Op::SetBackup(original),
                Op::SetMotif(original.forced_hints()),
                Op::SetTag,
            ]
        );
        assert_eq!(
            release_ops(original),
            [
                Op::DeleteTag,
                Op::SetMotif(decorated_hints()),
                Op::DeleteBackup,
            ]
        );
        assert_eq!(
            release_ops(OriginalMotif::absent()),
            [Op::DeleteTag, Op::DeleteMotif, Op::DeleteBackup]
        );
        let forced = acquire_ops(original)[1];
        assert_eq!(
            forced,
            Op::SetMotif(MotifHints([
                1 | MWM_HINTS_DECORATIONS | MWM_HINTS_FORCED_MARKER,
                0b1011,
                0,
                2,
                3,
            ]))
        );
    }
}

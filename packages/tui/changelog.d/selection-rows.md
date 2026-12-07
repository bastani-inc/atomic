### Added

- `Component.selectionRows?()` lets a component that scrolls rows of its own report which document rows its last render drew. `TuiAltScreen` holds a selection over it in document rows, so the highlight follows the text as the component scrolls and a copy reads rows scrolled out of view. `SelectionRowVersions`, `segmentRowChanges`, `lineRowChanges`, `mapSelectionRow`, `mapSelectionRange`, `placeSelectionRows`, and `stackSelectionRows` help build and forward it ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

### Fixed

- `TuiAltScreen` anchors a selection made in a `ScrollView` outside every overlay to the scroll view's rows even while an overlay is open elsewhere, and no longer draws a selection's highlight over an overlay above it ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

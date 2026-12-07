### Fixed

- An overlay opened with `showOverlay` now hides each Kitty or iTerm2 image whose rows it covers, including an image another overlay draws, until the overlay closes. Before, the image's own row stayed on screen in place of the overlay's row, and a Kitty image was drawn over the overlay's text below it ([#7538](https://github.com/bastani-inc/atomic/pull/7538)).

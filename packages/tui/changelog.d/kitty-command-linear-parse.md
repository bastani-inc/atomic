### Fixed

- Kitty image header parsing now scans lines in linear time instead of backtracking on repeated unterminated `\x1b_G` prefixes, preventing stalls on crafted terminal output.

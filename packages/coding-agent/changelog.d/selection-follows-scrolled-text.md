### Fixed

- In fullscreen mode, a text selection stays on the text you selected while a subagent's chat, a `/tasks` transcript, shell output, or task detail page scrolls, and in the main chat while a dialog such as an `ask_user_question` question is open. The selection can scroll out of view and back, and the copy on release returns all the selected text, including rows that scrolled out of view while you held the button, without the box border or scrollbar ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

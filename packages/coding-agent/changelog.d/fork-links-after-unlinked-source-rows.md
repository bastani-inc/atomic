### Fixed

- A fork reading a session's rows that an older build stored without entry links now has its own rows linked again once those rows are linked. Before, such a fork kept a row whose parent was one of them marked as broken until its links were next checked, where a session saving the same history row by row has it whole.

### Fixed

- `atomic snapshots cleanup` handles a stacked generation (a manifest whose image is its base with several `.bdiff` layers applied in order) as it handles one saved as a single diff: it keeps every generation the head's history names, prunes such a manifest once its chain's head has moved past it, and checks that each one is the generation its head or history says. So collecting never deletes the manifest of a generation a chain still keeps, once saves write stacked generations.

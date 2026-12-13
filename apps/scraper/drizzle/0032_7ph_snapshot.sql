CREATE TABLE IF NOT EXISTS australian_highlander_snapshot (
  id integer PRIMARY KEY CHECK (id = 1),
  points jsonb NOT NULL,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  source_date date NOT NULL,
  source_url text NOT NULL,
  matched integer NOT NULL,
  unmatched jsonb NOT NULL DEFAULT '[]'::jsonb
);

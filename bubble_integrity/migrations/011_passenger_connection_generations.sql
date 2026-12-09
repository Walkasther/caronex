BEGIN;
ALTER TABLE bubble_integrity.passenger_credit_connections
  ADD COLUMN generation_id text,
  ADD CONSTRAINT passenger_credit_connection_generation_check CHECK
    (generation_id IS NULL OR generation_id ~ '^[0-9]{10,20}x[0-9]{10,24}$');
CREATE TABLE bubble_integrity.passenger_credit_connection_generations (
  generation_id text PRIMARY KEY CHECK (generation_id ~ '^[0-9]{10,20}x[0-9]{10,24}$'),
  passenger_id text NOT NULL,
  driver_id text NOT NULL,
  trip_id text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (passenger_id,driver_id,trip_id)
    REFERENCES bubble_integrity.passenger_credit_connections(passenger_id,driver_id,trip_id)
);
COMMIT;

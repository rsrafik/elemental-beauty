-- "allow j-board access" on an event: j-board's communication team keep its
-- check-in page even once they've signed up for it.
ALTER TABLE "events" ADD COLUMN "jboard_access" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "download_link_clicks" ADD COLUMN "origem" varchar(60);--> statement-breakpoint
CREATE INDEX "download_link_clicks_origem_idx" ON "download_link_clicks" USING btree ("origem");
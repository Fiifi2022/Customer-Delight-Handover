# Customer Delight Handover - Render + PostgreSQL

This version is designed for multi-user use on Render. Team data is stored in PostgreSQL and synchronized record-by-record instead of saving one large JSON document.

## What changed

- Projects are stored in their own table.
- Handover entries are stored separately and linked to projects.
- Entry tags and links are stored separately.
- Action items are stored in their own table.
- Monthly goals and goal progress updates are stored separately.
- Notifications are stored per recipient.
- People/team members are tracked in a dedicated table.
- Settings remain in a single settings row.
- Saves send only changed/deleted records, which prevents unrelated simultaneous edits from overwriting each other.
- The browser checks for other users' updates every 3 seconds.
- Existing data from the older `app_state` JSON table is migrated automatically on the first deployment when the new tables are empty.

## Deploy on Render

1. Push this folder to a GitHub repository.
2. In Render, choose **New > Blueprint**.
3. Select the repository containing `render.yaml`.
4. Render will create the Node web service and PostgreSQL database and provide `DATABASE_URL` automatically.
5. Deploy the Blueprint and open the generated web-service URL.

## Existing Render deployment

If you already deployed the previous version, replace the repository contents with this version and redeploy the same service. Keep the same PostgreSQL database attached. On startup, the server checks for the old `app_state` table and migrates its data into the normalized schema when the normalized tables are still empty.

Before upgrading a production deployment, use the existing Admin > Export JSON Backup option as an extra safety copy.

## Multi-user behavior

Different users can safely make changes to separate records at the same time. For example, one user can update an action item while another creates a project or updates a monthly goal without the whole application state being overwritten.

When two people edit the exact same record at nearly the same time, the most recent completed update to that specific record wins. This is standard optimistic multi-user behavior for this version.

## API

- `GET /api/health` - checks web/database health.
- `GET /api/data` - reconstructs the current app view from normalized PostgreSQL tables.
- `POST /api/sync` - transactionally applies only the changed/deleted records from a client.

## Database tables

`app_settings`, `people`, `projects`, `handover_entries`, `entry_tags`, `entry_links`, `action_items`, `monthly_goals`, `goal_updates`, and `notifications`.

const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 10000;

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required. Attach a Render Postgres database.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
});

app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const defaultSettings = {
  teamPasscode: null,
  adminPasscode: null,
  dueReminderDays: 1,
  notifyAdminsAllActions: true,
  desktopAlerts: false,
  adminPeople: []
};

function emptyState() {
  return { settings: { ...defaultSettings }, people: [], projects: [], actionItems: [], monthlyGoals: [], notifications: [] };
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      team_passcode TEXT,
      admin_passcode TEXT,
      due_reminder_days INTEGER NOT NULL DEFAULT 1,
      notify_admins_all_actions BOOLEAN NOT NULL DEFAULT TRUE,
      desktop_alerts BOOLEAN NOT NULL DEFAULT FALSE,
      admin_people JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS people (
      name TEXT PRIMARY KEY,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      milestone TEXT NOT NULL DEFAULT '',
      estimated_time TEXT NOT NULL DEFAULT '',
      finish_date DATE,
      created_by TEXT,
      created_at BIGINT NOT NULL,
      updated_at_ms BIGINT NOT NULL,
      row_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS handover_entries (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      entry_date BIGINT NOT NULL,
      done TEXT NOT NULL DEFAULT '',
      pending TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT '',
      row_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS entry_tags (
      entry_id TEXT NOT NULL REFERENCES handover_entries(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (entry_id, tag)
    );

    CREATE TABLE IF NOT EXISTS entry_links (
      entry_id TEXT NOT NULL REFERENCES handover_entries(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      PRIMARY KEY (entry_id, url)
    );

    CREATE TABLE IF NOT EXISTS action_items (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      assignee TEXT NOT NULL DEFAULT '',
      due_date DATE,
      link TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_by TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      row_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS monthly_goals (
      id TEXT PRIMARY KEY,
      month TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      owner TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'notstarted',
      created_by TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      recurring BOOLEAN NOT NULL DEFAULT FALSE,
      recurrence_id TEXT,
      remind_day INTEGER NOT NULL DEFAULT 1,
      row_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS goal_updates (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES monthly_goals(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      by_name TEXT NOT NULL DEFAULT '',
      at_ms BIGINT NOT NULL,
      row_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      to_name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'Update',
      text TEXT NOT NULL,
      notification_key TEXT,
      created_at BIGINT NOT NULL,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      row_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS notifications_key_unique
      ON notifications(notification_key) WHERE notification_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS entries_project_idx ON handover_entries(project_id);
    CREATE INDEX IF NOT EXISTS actions_assignee_idx ON action_items(assignee);
    CREATE INDEX IF NOT EXISTS goals_owner_idx ON monthly_goals(owner);
    CREATE INDEX IF NOT EXISTS notifications_to_idx ON notifications(to_name, is_read);
  `);

  await pool.query(`
    INSERT INTO app_settings (id)
    VALUES (1)
    ON CONFLICT (id) DO NOTHING
  `);

  await migrateLegacyState();
}

async function normalizedDataExists(client) {
  const result = await client.query(`
    SELECT
      (SELECT COUNT(*) FROM projects) +
      (SELECT COUNT(*) FROM action_items) +
      (SELECT COUNT(*) FROM monthly_goals) +
      (SELECT COUNT(*) FROM notifications) AS count
  `);
  return Number(result.rows[0].count) > 0;
}

async function legacyTableExists(client) {
  const result = await client.query(`SELECT to_regclass('public.app_state') AS name`);
  return !!result.rows[0].name;
}

async function migrateLegacyState() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (await normalizedDataExists(client) || !(await legacyTableExists(client))) {
      await client.query('COMMIT');
      return;
    }
    const legacy = await client.query('SELECT data FROM app_state WHERE id = 1');
    if (!legacy.rows.length || !legacy.rows[0].data) {
      await client.query('COMMIT');
      return;
    }
    await importFullState(client, legacy.rows[0].data);
    await client.query('COMMIT');
    console.log('Migrated legacy app_state data into normalized tables.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function importFullState(client, state) {
  const settings = { ...defaultSettings, ...(state.settings || {}) };
  await client.query(`
    UPDATE app_settings SET
      team_passcode=$1, admin_passcode=$2, due_reminder_days=$3,
      notify_admins_all_actions=$4, desktop_alerts=$5, admin_people=$6::jsonb,
      updated_at=NOW()
    WHERE id=1
  `, [settings.teamPasscode, settings.adminPasscode, settings.dueReminderDays ?? 1,
      settings.notifyAdminsAllActions !== false, !!settings.desktopAlerts,
      JSON.stringify(Array.isArray(settings.adminPeople) ? settings.adminPeople : [])]);

  for (const name of state.people || []) await upsertPerson(client, name);
  for (const p of state.projects || []) {
    await upsertProject(client, p);
    if (p.createdBy) await upsertPerson(client, p.createdBy);
    for (const e of p.entries || []) await upsertEntry(client, { ...e, projectId: p.id });
  }
  for (const a of state.actionItems || []) await upsertAction(client, a);
  for (const g of state.monthlyGoals || []) {
    await upsertGoal(client, g);
    for (const u of g.updates || []) {
      const update = { ...u, id: u.id || legacyUpdateId(g.id, u) };
      await upsertGoalUpdate(client, { ...update, goalId: g.id });
    }
  }
  for (const n of state.notifications || []) await upsertNotification(client, n);
}

function legacyUpdateId(goalId, u) {
  const raw = `${goalId}|${u.at || 0}|${u.by || ''}|${u.text || ''}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `legacy-${goalId}-${(h >>> 0).toString(36)}`;
}

async function upsertPerson(client, name) {
  if (!name || typeof name !== 'string') return;
  await client.query(`INSERT INTO people(name) VALUES($1)
    ON CONFLICT(name) DO UPDATE SET updated_at=NOW()`, [name.trim()]);
}

async function upsertProject(client, p) {
  if (!p || !p.id || !p.name) return;
  await client.query(`
    INSERT INTO projects(id,name,milestone,estimated_time,finish_date,created_by,created_at,updated_at_ms)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(id) DO UPDATE SET
      name=EXCLUDED.name, milestone=EXCLUDED.milestone, estimated_time=EXCLUDED.estimated_time,
      finish_date=EXCLUDED.finish_date, created_by=COALESCE(EXCLUDED.created_by,projects.created_by),
      updated_at_ms=EXCLUDED.updated_at_ms, row_updated_at=NOW()
  `, [p.id, p.name, p.milestone || '', p.estimatedTime || '', p.finishDate || null,
      p.createdBy || null, Number(p.createdAt || Date.now()), Number(p.updatedAt || p.createdAt || Date.now())]);
}

async function upsertEntry(client, e) {
  if (!e || !e.id || !e.projectId) return;
  await client.query(`
    INSERT INTO handover_entries(id,project_id,entry_date,done,pending,author)
    VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(id) DO UPDATE SET
      project_id=EXCLUDED.project_id, entry_date=EXCLUDED.entry_date,
      done=EXCLUDED.done, pending=EXCLUDED.pending, author=EXCLUDED.author, row_updated_at=NOW()
  `, [e.id, e.projectId, Number(e.date || Date.now()), e.done || '', e.pending || '', e.author || '']);
  await client.query('DELETE FROM entry_tags WHERE entry_id=$1', [e.id]);
  for (const tag of e.tags || []) {
    await client.query('INSERT INTO entry_tags(entry_id,tag) VALUES($1,$2) ON CONFLICT DO NOTHING', [e.id, tag]);
    await upsertPerson(client, tag);
  }
  await client.query('DELETE FROM entry_links WHERE entry_id=$1', [e.id]);
  for (const url of e.links || []) await client.query('INSERT INTO entry_links(entry_id,url) VALUES($1,$2) ON CONFLICT DO NOTHING', [e.id, url]);
  if (e.author) await upsertPerson(client, e.author);
}

async function upsertAction(client, a) {
  if (!a || !a.id || !a.text) return;
  await client.query(`
    INSERT INTO action_items(id,text,assignee,due_date,link,status,created_by,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(id) DO UPDATE SET
      text=EXCLUDED.text, assignee=EXCLUDED.assignee, due_date=EXCLUDED.due_date,
      link=EXCLUDED.link, status=EXCLUDED.status, row_updated_at=NOW()
  `, [a.id, a.text, a.assignee || '', a.dueDate || null, a.link || null, a.status || 'open', a.createdBy || '', Number(a.createdAt || Date.now())]);
  if (a.assignee) await upsertPerson(client, a.assignee);
  if (a.createdBy) await upsertPerson(client, a.createdBy);
}

async function upsertGoal(client, g) {
  if (!g || !g.id || !g.text) return;
  await client.query(`
    INSERT INTO monthly_goals(id,month,text,owner,status,created_by,created_at,recurring,recurrence_id,remind_day)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT(id) DO UPDATE SET
      month=EXCLUDED.month, text=EXCLUDED.text, owner=EXCLUDED.owner, status=EXCLUDED.status,
      recurring=EXCLUDED.recurring, recurrence_id=EXCLUDED.recurrence_id,
      remind_day=EXCLUDED.remind_day, row_updated_at=NOW()
  `, [g.id, g.month || '', g.text, g.owner || '', g.status || 'notstarted', g.createdBy || '',
      Number(g.createdAt || Date.now()), !!g.recurring, g.recurrenceId || null, Number(g.remindDay || 1)]);
  if (g.owner) await upsertPerson(client, g.owner);
  if (g.createdBy) await upsertPerson(client, g.createdBy);
}

async function upsertGoalUpdate(client, u) {
  if (!u || !u.id || !u.goalId || !u.text) return;
  await client.query(`
    INSERT INTO goal_updates(id,goal_id,text,by_name,at_ms)
    VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(id) DO UPDATE SET text=EXCLUDED.text, by_name=EXCLUDED.by_name,
      at_ms=EXCLUDED.at_ms, row_updated_at=NOW()
  `, [u.id, u.goalId, u.text, u.by || '', Number(u.at || Date.now())]);
  if (u.by) await upsertPerson(client, u.by);
}

async function upsertNotification(client, n) {
  if (!n || !n.id || !n.to || !n.text) return;
  try {
    await client.query(`
      INSERT INTO notifications(id,to_name,type,text,notification_key,created_at,is_read)
      VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(id) DO UPDATE SET
        to_name=EXCLUDED.to_name, type=EXCLUDED.type, text=EXCLUDED.text,
        notification_key=EXCLUDED.notification_key, is_read=EXCLUDED.is_read, row_updated_at=NOW()
    `, [n.id, n.to, n.type || 'Update', n.text, n.key || null, Number(n.createdAt || Date.now()), !!n.read]);
  } catch (error) {
    if (error.code !== '23505') throw error;
  }
  await upsertPerson(client, n.to);
}

async function readState(client = pool) {
  const [settingsR, peopleR, projectsR, entriesR, tagsR, linksR, actionsR, goalsR, updatesR, noticesR] = await Promise.all([
    client.query('SELECT * FROM app_settings WHERE id=1'),
    client.query('SELECT name FROM people ORDER BY name'),
    client.query('SELECT * FROM projects ORDER BY updated_at_ms DESC'),
    client.query('SELECT * FROM handover_entries ORDER BY entry_date DESC'),
    client.query('SELECT entry_id,tag FROM entry_tags'),
    client.query('SELECT entry_id,url FROM entry_links'),
    client.query('SELECT * FROM action_items ORDER BY created_at DESC'),
    client.query('SELECT * FROM monthly_goals ORDER BY month DESC, created_at DESC'),
    client.query('SELECT * FROM goal_updates ORDER BY at_ms DESC'),
    client.query('SELECT * FROM notifications ORDER BY created_at DESC')
  ]);

  const s = settingsR.rows[0] || {};
  const state = emptyState();
  state.settings = {
    teamPasscode: s.team_passcode ?? null,
    adminPasscode: s.admin_passcode ?? null,
    dueReminderDays: s.due_reminder_days ?? 1,
    notifyAdminsAllActions: s.notify_admins_all_actions !== false,
    desktopAlerts: !!s.desktop_alerts,
    adminPeople: Array.isArray(s.admin_people) ? s.admin_people : []
  };
  state.people = peopleR.rows.map(r => r.name);

  const tagsByEntry = new Map();
  for (const r of tagsR.rows) { if (!tagsByEntry.has(r.entry_id)) tagsByEntry.set(r.entry_id, []); tagsByEntry.get(r.entry_id).push(r.tag); }
  const linksByEntry = new Map();
  for (const r of linksR.rows) { if (!linksByEntry.has(r.entry_id)) linksByEntry.set(r.entry_id, []); linksByEntry.get(r.entry_id).push(r.url); }
  const entriesByProject = new Map();
  for (const r of entriesR.rows) {
    if (!entriesByProject.has(r.project_id)) entriesByProject.set(r.project_id, []);
    entriesByProject.get(r.project_id).push({ id:r.id, date:Number(r.entry_date), done:r.done, pending:r.pending, author:r.author, tags:tagsByEntry.get(r.id)||[], links:linksByEntry.get(r.id)||[] });
  }
  state.projects = projectsR.rows.map(r => ({
    id:r.id, name:r.name, milestone:r.milestone, estimatedTime:r.estimated_time,
    finishDate:r.finish_date ? String(r.finish_date).slice(0,10) : null, createdBy:r.created_by,
    createdAt:Number(r.created_at), updatedAt:Number(r.updated_at_ms), entries:entriesByProject.get(r.id)||[]
  }));

  state.actionItems = actionsR.rows.map(r => ({
    id:r.id, text:r.text, assignee:r.assignee, dueDate:r.due_date ? String(r.due_date).slice(0,10) : null,
    link:r.link, status:r.status, createdBy:r.created_by, createdAt:Number(r.created_at)
  }));

  const updatesByGoal = new Map();
  for (const r of updatesR.rows) {
    if (!updatesByGoal.has(r.goal_id)) updatesByGoal.set(r.goal_id, []);
    updatesByGoal.get(r.goal_id).push({ id:r.id, text:r.text, by:r.by_name, at:Number(r.at_ms) });
  }
  state.monthlyGoals = goalsR.rows.map(r => ({
    id:r.id, month:r.month, text:r.text, owner:r.owner, status:r.status, createdBy:r.created_by,
    createdAt:Number(r.created_at), recurring:!!r.recurring, recurrenceId:r.recurrence_id,
    remindDay:r.remind_day, updates:updatesByGoal.get(r.id)||[]
  }));

  state.notifications = noticesR.rows.map(r => ({
    id:r.id, to:r.to_name, type:r.type, text:r.text, key:r.notification_key,
    createdAt:Number(r.created_at), read:!!r.is_read
  }));
  return state;
}

async function applyChanges(client, changes) {
  if (!changes || typeof changes !== 'object') return;
  if (changes.settings) {
    const s = { ...defaultSettings, ...changes.settings };
    await client.query(`UPDATE app_settings SET team_passcode=$1,admin_passcode=$2,due_reminder_days=$3,
      notify_admins_all_actions=$4,desktop_alerts=$5,admin_people=$6::jsonb,updated_at=NOW() WHERE id=1`,
      [s.teamPasscode, s.adminPasscode, s.dueReminderDays ?? 1, s.notifyAdminsAllActions !== false,
       !!s.desktopAlerts, JSON.stringify(Array.isArray(s.adminPeople)?s.adminPeople:[])]);
  }
  for (const name of changes.peopleUpsert || []) await upsertPerson(client, name);
  for (const p of changes.projectsUpsert || []) await upsertProject(client, p);
  for (const id of changes.projectsDelete || []) await client.query('DELETE FROM projects WHERE id=$1', [id]);
  for (const e of changes.entriesUpsert || []) await upsertEntry(client, e);
  for (const id of changes.entriesDelete || []) await client.query('DELETE FROM handover_entries WHERE id=$1', [id]);
  for (const a of changes.actionsUpsert || []) await upsertAction(client, a);
  for (const id of changes.actionsDelete || []) await client.query('DELETE FROM action_items WHERE id=$1', [id]);
  for (const g of changes.goalsUpsert || []) await upsertGoal(client, g);
  for (const id of changes.goalsDelete || []) await client.query('DELETE FROM monthly_goals WHERE id=$1', [id]);
  for (const u of changes.goalUpdatesUpsert || []) await upsertGoalUpdate(client, u);
  for (const id of changes.goalUpdatesDelete || []) await client.query('DELETE FROM goal_updates WHERE id=$1', [id]);
  for (const n of changes.notificationsUpsert || []) await upsertNotification(client, n);
  for (const id of changes.notificationsDelete || []) await client.query('DELETE FROM notifications WHERE id=$1', [id]);
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected', storage: 'normalized-postgres' });
  } catch (error) {
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});

app.get('/api/data', async (_req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await readState(), updatedAt: new Date().toISOString() });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Unable to load shared data' });
  }
});

app.post('/api/sync', async (req, res) => {
  const changes = req.body && req.body.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return res.status(400).json({ error: 'Invalid changes payload' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await applyChanges(client, changes);
    const state = await readState(client);
    await client.query('COMMIT');
    res.json({ ok: true, data: state, updatedAt: new Date().toISOString() });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error);
    res.status(500).json({ error: 'Unable to sync changes' });
  } finally {
    client.release();
  }
});

app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

initDb()
  .then(() => app.listen(PORT, '0.0.0.0', () => console.log(`Customer Delight Handover running on port ${PORT}`)))
  .catch((error) => {
    console.error('Database initialization failed:', error);
    process.exit(1);
  });

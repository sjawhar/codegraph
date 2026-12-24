import type { SqliteDatabase } from '../db/sqlite-adapter';
import { columns } from './replay-facts';

export function seedReplayPaths(db: SqliteDatabase, scanned: readonly string[], changed: ReadonlySet<string>, deleted: ReadonlySet<string>): void {
  db.exec('CREATE TEMP TABLE replay_path (path TEXT PRIMARY KEY, position INTEGER NOT NULL, changed INTEGER NOT NULL) WITHOUT ROWID');
  const put = db.prepare('INSERT INTO temp.replay_path VALUES (?, ?, ?)');
  db.transaction(() => {
    let position = 0;
    for (const file of scanned) {
      if (!deleted.has(file)) put.run(file, position, Number(changed.has(file)));
      position++;
    }
  })();
}

export function installReplayNodes(db: SqliteDatabase): void {
  const nodeColumns = columns(db, 'replay_nodes');
  const csv = nodeColumns.join(', ');
  const fromNew = nodeColumns.map((name) => `NEW.${name}`).join(', ');
  const assignments = nodeColumns.map((name) => `${name} = NEW.${name}`).join(', ');
  db.exec(`
    INSERT INTO main.mask_path SELECT f.path FROM base.files f
      WHERE NOT EXISTS (SELECT 1 FROM temp.replay_path p WHERE p.path = f.path AND p.changed = 0);
    INSERT INTO main.replay_files SELECT * FROM extracted.files;
    CREATE TEMP VIEW files AS SELECT * FROM main.replay_files UNION ALL SELECT f.* FROM base.files f
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_path m WHERE m.path = f.path);

    INSERT OR IGNORE INTO main.mask_node SELECT n.id FROM base.nodes n
      WHERE n.rowid > (SELECT max_order FROM base.raw_nodes_scope);
    INSERT OR IGNORE INTO main.mask_node SELECT n.id FROM base.raw_nodes_mask m
      CROSS JOIN base.nodes n ON n.id = m.id;
    INSERT OR IGNORE INTO main.mask_node SELECT n.id FROM base.raw_nodes r
      CROSS JOIN base.nodes n ON n.id = r.id;
    INSERT OR IGNORE INTO main.mask_node SELECT n.id FROM main.mask_path p
      CROSS JOIN base.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path;
    INSERT INTO main.replay_nodes (${csv}) SELECT ${csv} FROM base.raw_nodes r
      WHERE EXISTS (SELECT 1 FROM temp.replay_path p WHERE p.path = r.file_path AND p.changed = 0)
      ORDER BY raw_order;
    INSERT INTO main.replay_nodes (${csv}) SELECT ${csv} FROM extracted.nodes ORDER BY rowid;
    CREATE TEMP VIEW nodes AS
      SELECT m.rowid, m.* FROM main.replay_nodes m
      UNION ALL SELECT -n.rowid, n.* FROM base.nodes n WHERE NOT EXISTS (SELECT 1 FROM main.mask_node m WHERE m.node_id = n.id);

    CREATE TEMP TABLE replay_member_mask (owner TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT OR IGNORE INTO temp.replay_member_mask SELECT b.owner FROM base.object_members b
      WHERE b.id > (SELECT max_order FROM base.raw_object_members_scope);
    INSERT OR IGNORE INTO temp.replay_member_mask SELECT b.owner FROM base.raw_object_members_mask m
      CROSS JOIN base.object_members b ON b.id = m.id;
    INSERT OR IGNORE INTO temp.replay_member_mask SELECT b.owner FROM base.raw_object_members r
      CROSS JOIN base.object_members b ON b.id = r.id;
    INSERT OR IGNORE INTO temp.replay_member_mask SELECT b.owner FROM main.mask_path p
      CROSS JOIN base.nodes n INDEXED BY idx_nodes_file_path ON n.file_path = p.path
      CROSS JOIN base.object_members b ON b.owner = n.id;
    INSERT INTO main.replay_members (owner, lines, names)
      SELECT r.owner, r.lines, r.names FROM base.raw_object_members r JOIN nodes n ON n.id = r.owner
      WHERE EXISTS (SELECT 1 FROM temp.replay_path p WHERE p.path = n.file_path AND p.changed = 0)
      ORDER BY r.raw_order;
    INSERT INTO main.replay_members (owner, lines, names) SELECT owner, lines, names FROM extracted.object_members ORDER BY id;
    CREATE TEMP VIEW object_members AS
      SELECT * FROM main.replay_members UNION ALL
      SELECT -b.id, b.owner, b.lines, b.names FROM base.object_members b WHERE NOT EXISTS (
        SELECT 1 FROM temp.replay_member_mask m WHERE m.owner = b.owner
      );
    CREATE TEMP TRIGGER replay_insert_member INSTEAD OF INSERT ON object_members BEGIN
      INSERT OR IGNORE INTO replay_member_mask SELECT NEW.owner WHERE EXISTS (SELECT 1 FROM base.object_members WHERE owner = NEW.owner);
      INSERT INTO replay_members (owner, lines, names) VALUES (NEW.owner, NEW.lines, NEW.names);
    END;

    CREATE TEMP TRIGGER replay_delete_node INSTEAD OF DELETE ON nodes BEGIN
      DELETE FROM edges WHERE source = OLD.id OR target = OLD.id;
      DELETE FROM unresolved_refs WHERE from_node_id = OLD.id;
      DELETE FROM replay_members WHERE owner = OLD.id;
      INSERT OR IGNORE INTO replay_member_mask SELECT OLD.id WHERE EXISTS (SELECT 1 FROM base.object_members WHERE owner = OLD.id);
      DELETE FROM replay_nodes WHERE id = OLD.id;
      INSERT OR IGNORE INTO mask_node SELECT OLD.id WHERE EXISTS (SELECT 1 FROM base.nodes WHERE id = OLD.id);
    END;
    CREATE TEMP TRIGGER replay_insert_node INSTEAD OF INSERT ON nodes BEGIN
      DELETE FROM nodes WHERE id = NEW.id;
      INSERT OR IGNORE INTO mask_node SELECT NEW.id WHERE EXISTS (SELECT 1 FROM base.nodes WHERE id = NEW.id);
      INSERT INTO replay_nodes (${csv}) VALUES (${fromNew});
    END;
    CREATE TEMP TRIGGER replay_update_node INSTEAD OF UPDATE ON nodes BEGIN
      INSERT OR IGNORE INTO mask_node SELECT OLD.id WHERE EXISTS (SELECT 1 FROM base.nodes WHERE id = OLD.id);
      UPDATE replay_nodes SET ${assignments} WHERE id = OLD.id;
      INSERT INTO replay_nodes (${csv}) SELECT ${fromNew} WHERE NOT EXISTS (SELECT 1 FROM main.replay_nodes WHERE id = OLD.id);
    END;
  `);
}

export function sealReplayNodes(db: SqliteDatabase): void {
  const equal = columns(db, 'replay_nodes').filter((name) => name !== 'updated_at').map((name) => `b.${name} IS n.${name}`).join(' AND ');
  db.exec(`
    CREATE TEMP TABLE restored_node (id TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT INTO temp.restored_node SELECT n.id FROM main.replay_nodes n JOIN base.nodes b ON b.id = n.id
      WHERE ${equal} AND NOT EXISTS (SELECT 1 FROM main.mask_path m WHERE m.path = n.file_path)
        AND NOT EXISTS (SELECT 1 FROM temp.replay_member_mask m WHERE m.owner = n.id);
    DELETE FROM main.replay_nodes WHERE id IN (SELECT id FROM temp.restored_node);
    DELETE FROM main.mask_node WHERE node_id IN (SELECT id FROM temp.restored_node);
    INSERT INTO main.replay_members (owner, lines, names) SELECT b.owner, b.lines, b.names FROM base.object_members b
      WHERE EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = b.owner)
        AND NOT EXISTS (SELECT 1 FROM temp.replay_member_mask m WHERE m.owner = b.owner);
    INSERT INTO main.replay_nodes SELECT b.* FROM base.nodes b JOIN temp.replay_member_mask m ON m.owner = b.id
      WHERE NOT EXISTS (SELECT 1 FROM main.mask_node n WHERE n.node_id = b.id);
    INSERT OR IGNORE INTO main.mask_node SELECT b.owner FROM base.object_members b
      JOIN temp.replay_member_mask m ON m.owner = b.owner;
    DROP VIEW temp.object_members;
    DROP VIEW temp.nodes;
    DROP VIEW temp.files;
  `);
}

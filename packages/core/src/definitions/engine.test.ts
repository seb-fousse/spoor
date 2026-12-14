import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../db/platform";
import { migrate } from "../db/schema/migrate";
import { TABLE_COLUMNS } from "../db/schema/tables";
import { transaction } from "../db/transaction";
import { newId } from "../lib/ids";
import { expectSpoorError } from "../testing/expect-spoor-error";
import { createInMemoryDatabase } from "../testing/in-memory-database";
import {
  addField,
  countFieldValues,
  createFields,
  deleteField,
  draftFields,
  getFields,
  MANUAL,
  type NewField,
  readValues,
  readValuesBatch,
  reorderFields,
  setValues,
  updateField,
  type ValueRecord,
  validateValues,
  writeValues,
} from "./engine";
import { type DefinitionTables, LOG_TABLES, THING_TABLES } from "./tables";

// Exercised through the thing tables; another slice's descriptor reuses all of it.
const T = THING_TABLES;
const AT = 1_000;

describe.each<DefinitionTables>([THING_TABLES, LOG_TABLES])("descriptor $typeKind", (tables) => {
  it("names real tables and columns", () => {
    const has = (table: keyof typeof TABLE_COLUMNS, column: string) =>
      expect(Object.keys(TABLE_COLUMNS[table]), `${table}.${column}`).toContain(column);
    for (const table of [tables.fields, tables.records]) has(table, tables.typeIdColumn);
    for (const column of ["value_type", "required", "constraints", "option_labels"]) {
      has(tables.fields, column);
    }
    has(tables.values, tables.recordIdColumn);
    has(tables.types, "updated_at");
  });
});

describe("definitions", () => {
  let db: Database & { close(): void };

  beforeEach(async () => {
    db = createInMemoryDatabase();
    await migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  /** A thing type with `fields`, as the things repository creates one. */
  const createType = async (fields: readonly NewField[], name = "Person") => {
    const id = newId();
    const drafts = draftFields(T, fields);
    await db.execute(
      `INSERT INTO thing_types (id, name, title_field_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, name, drafts[0]?.id ?? newId(), AT, AT],
    );
    await createFields(db, T, id, drafts, AT);
    return { id, fieldIds: drafts.map((d) => d.id) };
  };

  const createThing = async (typeId: string): Promise<ValueRecord> => {
    const id = newId();
    await db.execute(
      `INSERT INTO things (id, thing_type_id, source, created_at, updated_at)
       VALUES (?, ?, 'manual', ?, ?)`,
      [id, typeId, AT, AT],
    );
    return { id, typeId };
  };

  const valueRows = (thingId: string) =>
    db.query<Record<string, unknown>>(
      "SELECT * FROM thing_field_values WHERE thing_id = ? ORDER BY value_ref, field_id",
      [thingId],
    );

  const updatedAt = async (thingId: string) =>
    (
      await db.query<{ updated_at: number }>("SELECT updated_at FROM things WHERE id = ?", [
        thingId,
      ])
    )[0].updated_at;

  const manual = (writtenAt = 2_000) => ({ writtenBy: MANUAL, writtenAt });

  describe("creating a type", () => {
    it("writes fields in input order with canonical shapes", async () => {
      const { id, fieldIds } = await createType([
        { name: " Name ", valueType: "text", required: true },
        {
          name: "Mood",
          valueType: "enum",
          constraints: {
            options: [
              { order: 2, key: "b" },
              { key: "a", order: 1 },
            ],
          },
          optionLabels: { a: " Happy " },
        },
      ]);
      expect(await getFields(db, T, id)).toEqual([
        {
          id: fieldIds[0],
          typeId: id,
          name: "Name",
          position: 0,
          optionLabels: {},
          shape: { valueType: "text", constraints: {} },
          required: true,
          createdAt: AT,
          updatedAt: AT,
        },
        expect.objectContaining({
          id: fieldIds[1],
          position: 1,
          optionLabels: { a: "Happy" },
          shape: {
            valueType: "enum",
            constraints: {
              options: [
                { key: "a", order: 1 },
                { key: "b", order: 2 },
              ],
            },
          },
          required: false,
        }),
      ]);
      expect(
        await db.query("SELECT constraints FROM thing_fields WHERE id = ?", [fieldIds[1]]),
      ).toEqual([{ constraints: '{"options":[{"key":"a","order":1},{"key":"b","order":2}]}' }]);
    });

    it.each([
      ["a blank name", { name: " ", valueType: "text" }, "name"],
      ["a metric-only type", { name: "x", valueType: "multi_enum" }, "valueType"],
      [
        "bad constraints",
        { name: "x", valueType: "number", constraints: { min: "1" } },
        "constraints",
      ],
      ["bad labels", { name: "x", valueType: "text", optionLabels: { a: "" } }, "optionLabels"],
    ])("refuses a field with %s, naming it", async (_, field, property) => {
      const error = await expectSpoorError(() => draftFields(T, [field as NewField]), "invalid", {
        entity: "thing_field",
        field: property,
      });
      expect(error.details.id).toBeTypeOf("string");
    });

    it("refuses two fields with the same name", async () => {
      await expectSpoorError(
        () =>
          draftFields(T, [
            { name: "Title", valueType: "text" },
            { name: " TITLE", valueType: "number" },
          ]),
        "conflict",
        { entity: "thing_field", field: "name" },
      );
    });

    it("refuses a reference to a thing type that does not exist", async () => {
      const missing = newId();
      await expectSpoorError(
        createType([{ name: "Friend", valueType: "ref", constraints: { thingTypeId: missing } }]),
        "not_found",
        { entity: "thing_type", id: missing },
      );
    });

    it("allows a type to reference itself", async () => {
      const id = newId();
      const drafts = draftFields(T, [
        { name: "Name", valueType: "text", required: true },
        { name: "Friends", valueType: "multi_ref", constraints: { thingTypeId: id } },
      ]);
      await db.execute(
        `INSERT INTO thing_types (id, name, title_field_id, created_at, updated_at)
         VALUES (?, 'Person', ?, 0, 0)`,
        [id, drafts[0].id],
      );
      await createFields(db, T, id, drafts, AT);
      expect(await getFields(db, T, id)).toHaveLength(2);
    });

    it("runs inside the caller's transaction", async () => {
      await expect(
        transaction(db, () => createType([{ name: "Name", valueType: "text" }])),
      ).resolves.toBeDefined();
    });
  });

  describe("adding fields", () => {
    const fields: NewField[] = [
      { name: "Name", valueType: "text", required: true },
      { name: "Rating", valueType: "number", constraints: { min: 1, max: 5 } },
    ];

    it("adds a field after the others", async () => {
      const { id, fieldIds } = await createType(fields);
      const seen = await addField(db, T, id, { name: "Seen", valueType: "boolean" }, 2_000);
      expect((await getFields(db, T, id)).map((f) => [f.id, f.position, f.createdAt])).toEqual([
        [fieldIds[0], 0, AT],
        [fieldIds[1], 1, AT],
        [seen, 2, 2_000],
      ]);
    });

    it("requires unique names, ignoring case and surrounding spaces", async () => {
      const { id, fieldIds } = await createType(fields);
      await expectSpoorError(
        addField(db, T, id, { name: " name ", valueType: "text" }, 2_000),
        "conflict",
        { entity: "thing_field", field: "name" },
      );
      // A deleted field's name is free again.
      await deleteField(db, T, fieldIds[1]);
      await addField(db, T, id, { name: "Rating", valueType: "text" }, 2_000);
    });

    it("refuses a reference to a deleted or archived thing type", async () => {
      const { id } = await createType(fields);
      const gone = await createType(fields, "Gone");
      await db.execute("DELETE FROM thing_types WHERE id = ?", [gone.id]);
      const ref = (thingTypeId: string) => ({
        name: "Ref",
        valueType: "ref" as const,
        constraints: { thingTypeId },
      });
      await expectSpoorError(addField(db, T, id, ref(gone.id), 2_000), "not_found", {
        entity: "thing_type",
        id: gone.id,
      });
      const target = await createType(fields, "Target");
      await db.execute("UPDATE thing_types SET archived_at = 1 WHERE id = ?", [target.id]);
      const archived = { entity: "thing_type", id: target.id } as const;
      await expectSpoorError(addField(db, T, id, ref(target.id), 2_000), "archived", archived);
      await expectSpoorError(createType([ref(target.id)], "New"), "archived", archived);
    });

    it("refuses an unknown type", async () => {
      const typeId = newId();
      await expectSpoorError(addField(db, T, typeId, fields[0], 2_000), "not_found", {
        entity: "thing_type",
        id: typeId,
      });
    });

    it("reports a corrupt stored definition as a bug, not as invalid input", async () => {
      const { id, fieldIds } = await createType([{ name: "Name", valueType: "text" }]);
      await db.execute(`UPDATE thing_fields SET constraints = '{"bogus":1}' WHERE id = ?`, [
        fieldIds[0],
      ]);
      await expectSpoorError(getFields(db, T, id), "internal", {
        entity: "thing_field",
        id: fieldIds[0],
      });
    });
  });

  describe("updating, reordering and deleting fields", () => {
    it("renames and relabels", async () => {
      const { id, fieldIds } = await createType([{ name: "Name", valueType: "text" }]);
      await updateField(db, T, fieldIds[0], { name: " Title ", optionLabels: { a: "A" } }, 2_000);
      expect((await getFields(db, T, id))[0]).toMatchObject({
        name: "Title",
        optionLabels: { a: "A" },
        updatedAt: 2_000,
      });
      await expectSpoorError(updateField(db, T, fieldIds[0], { name: "" }, 2_000), "invalid", {
        entity: "thing_field",
        id: fieldIds[0],
        field: "name",
      });
      const missing = newId();
      await expectSpoorError(updateField(db, T, missing, {}, 2_000), "not_found", {
        entity: "thing_field",
        id: missing,
      });
    });

    it("keeps option labels a patch leaves out, and clears them with {}", async () => {
      const { id, fieldIds } = await createType([
        {
          name: "Mood",
          valueType: "enum",
          constraints: { options: [{ key: "a", order: 1 }] },
          optionLabels: { a: "Happy" },
        },
      ]);
      const labels = async () => (await getFields(db, T, id))[0].optionLabels;
      await updateField(db, T, fieldIds[0], { required: true }, 2_000);
      expect(await labels()).toEqual({ a: "Happy" });
      await updateField(db, T, fieldIds[0], { optionLabels: {} }, 3_000);
      expect(await labels()).toEqual({});
    });

    it("changes the required flag and constraints for the same value type", async () => {
      const { id, fieldIds } = await createType([
        { name: "Rating", valueType: "number", constraints: { min: 1, max: 5 } },
      ]);
      await updateField(db, T, fieldIds[0], { required: true, constraints: { max: 10 } }, 2_000);
      expect((await getFields(db, T, id))[0]).toMatchObject({
        required: true,
        shape: { valueType: "number", constraints: { max: 10 } },
      });
      await expectSpoorError(
        updateField(db, T, fieldIds[0], { constraints: { options: [] } }, 2_000),
        "invalid",
        { entity: "thing_field", id: fieldIds[0], field: "constraints", constraint: "options" },
      );
      await expectSpoorError(
        updateField(db, T, fieldIds[0], { required: "yes" as never }, 2_000),
        "invalid",
        { entity: "thing_field", id: fieldIds[0], field: "required" },
      );
    });

    it("keeps the thing type a reference field refers to", async () => {
      const person = await createType([{ name: "Name", valueType: "text" }]);
      const other = await createType([{ name: "Name", valueType: "text" }], "Other");
      const { fieldIds } = await createType(
        [{ name: "Friend", valueType: "ref", constraints: { thingTypeId: person.id } }],
        "Group",
      );
      await expectSpoorError(
        updateField(db, T, fieldIds[0], { constraints: { thingTypeId: other.id } }, 2_000),
        "invalid",
        { entity: "thing_field", id: fieldIds[0], field: "constraints" },
      );
      await updateField(db, T, fieldIds[0], { constraints: { thingTypeId: person.id } }, 2_000);
    });

    it("refuses a rename to another field's name, but not to its own in another case", async () => {
      const { fieldIds } = await createType([
        { name: "Title", valueType: "text" },
        { name: "Year", valueType: "number" },
      ]);
      await expectSpoorError(
        updateField(db, T, fieldIds[1], { name: "title " }, 2_000),
        "conflict",
        {
          entity: "thing_field",
          id: fieldIds[1],
          field: "name",
        },
      );
      await updateField(db, T, fieldIds[0], { name: "TITLE" }, 2_000);
    });

    it("reorders the type's fields, each listed once", async () => {
      const { id, fieldIds } = await createType([
        { name: "A", valueType: "text" },
        { name: "B", valueType: "text" },
        { name: "C", valueType: "text" },
      ]);
      const [a, b, c] = fieldIds;
      await reorderFields(db, T, id, [c, a, b], 2_000);
      expect((await getFields(db, T, id)).map((f) => f.name)).toEqual(["C", "A", "B"]);
      const fieldIdsOf = { entity: "thing_type", id, field: "fieldIds" } as const;
      await expectSpoorError(reorderFields(db, T, id, [c, a], 2_000), "invalid", fieldIdsOf);
      await expectSpoorError(reorderFields(db, T, id, [c, a, a], 2_000), "invalid", fieldIdsOf);
    });

    it("counts, then deletes a field's values with it", async () => {
      const person = await createType([{ name: "Name", valueType: "text" }]);
      const { id, fieldIds } = await createType(
        [
          { name: "Title", valueType: "text" },
          { name: "Cast", valueType: "multi_ref", constraints: { thingTypeId: person.id } },
        ],
        "Movie",
      );
      const [title, cast] = fieldIds;
      const people = [await createThing(person.id), await createThing(person.id)];
      for (const t of ["Alien", "Heat"]) {
        const movie = await createThing(id);
        await setValues(
          db,
          T,
          movie,
          { [title]: t, [cast]: t === "Alien" ? people.map((p) => p.id) : [] },
          manual(),
        );
      }
      // Two rows for one movie: records are counted, not rows.
      expect(await countFieldValues(db, T, cast)).toBe(1);
      expect(await countFieldValues(db, T, title)).toBe(2);
      await deleteField(db, T, cast);
      expect((await getFields(db, T, id)).map((f) => f.id)).toEqual([title]);
      expect(
        await db.query("SELECT id FROM thing_field_values WHERE field_id = ?", [cast]),
      ).toEqual([]);
      const gone = { entity: "thing_field", id: cast } as const;
      await expectSpoorError(deleteField(db, T, cast), "not_found", gone);
      await expectSpoorError(countFieldValues(db, T, cast), "not_found", gone);
    });
  });

  describe("values", () => {
    /** A Person type and a Movie type covering every field value type. */
    const setup = async () => {
      const person = await createType([{ name: "Name", valueType: "text", required: true }]);
      const movie = await createType(
        [
          { name: "Title", valueType: "text", required: true },
          { name: "Year", valueType: "number" },
          {
            name: "Format",
            valueType: "enum",
            constraints: { options: [{ key: "cinema", order: 1 }] },
          },
          { name: "Seen", valueType: "boolean" },
          { name: "Watched on", valueType: "date" },
          { name: "Released", valueType: "datetime" },
          { name: "Director", valueType: "ref", constraints: { thingTypeId: person.id } },
          { name: "With", valueType: "multi_ref", constraints: { thingTypeId: person.id } },
        ],
        "Movie",
      );
      const [title, year, format, seen, watched, released, director, withPeople] = movie.fieldIds;
      const people = [];
      for (const name of ["Alex", "Sam", "Kim"]) {
        const thing = await createThing(person.id);
        await setValues(db, T, thing, { [person.fieldIds[0]]: name }, manual(AT));
        people.push(thing.id);
      }
      return {
        person,
        movie,
        people,
        f: { title, year, format, seen, watched, released, director, withPeople },
      };
    };

    it("writes one row per value and one per referenced thing, and reads them back", async () => {
      const { movie, people, f } = await setup();
      const thing = await createThing(movie.id);
      const values = {
        [f.title]: "Alien",
        [f.year]: 1979,
        [f.format]: "cinema",
        [f.seen]: false,
        [f.watched]: "2026-10-27",
        [f.released]: Date.UTC(1979, 4, 25),
        [f.director]: people[0],
        [f.withPeople]: [people[2], people[1]],
      };
      await setValues(db, T, thing, values, manual());
      expect(await readValues(db, T, thing)).toEqual({
        ...values,
        [f.withPeople]: [people[1], people[2]].sort(),
      });
      const rows = await valueRows(thing.id);
      expect(rows).toHaveLength(9);
      expect(rows.find((r) => r.field_id === f.seen)).toMatchObject({
        value_bool: 0,
        value_text: null,
        written_by: "manual",
        written_at: 2_000,
      });
      expect(await updatedAt(thing.id)).toBe(2_000);
    });

    it("clears an optional value by removing its rows", async () => {
      const { movie, people, f } = await setup();
      const thing = await createThing(movie.id);
      await setValues(
        db,
        T,
        thing,
        { [f.title]: "Alien", [f.year]: 1979, [f.withPeople]: people },
        manual(),
      );
      await setValues(db, T, thing, { [f.year]: null, [f.withPeople]: [] }, manual());
      expect(await readValues(db, T, thing)).toEqual({ [f.title]: "Alien" });
      expect(await valueRows(thing.id)).toHaveLength(1);
    });

    it("updates rows in place and diffs multi_ref members", async () => {
      const { movie, people, f } = await setup();
      const thing = await createThing(movie.id);
      await setValues(
        db,
        T,
        thing,
        { [f.title]: "Alien", [f.withPeople]: [people[0], people[1]] },
        manual(),
      );
      const before = await valueRows(thing.id);
      await setValues(
        db,
        T,
        thing,
        { [f.title]: "Aliens", [f.withPeople]: [people[1], people[2]] },
        manual(3_000),
      );
      const after = await valueRows(thing.id);
      const idOf = (rows: Record<string, unknown>[], match: Record<string, unknown>) =>
        rows.find((r) => Object.entries(match).every(([k, v]) => r[k] === v))?.id;
      expect(idOf(after, { field_id: f.title })).toBe(idOf(before, { field_id: f.title }));
      expect(idOf(after, { value_ref: people[1] })).toBe(idOf(before, { value_ref: people[1] }));
      expect(idOf(after, { value_ref: people[0] })).toBeUndefined();
      // The field is written as a whole, so the kept member's provenance moves too.
      expect(after.filter((r) => r.field_id === f.withPeople).map((r) => r.written_at)).toEqual([
        3_000, 3_000,
      ]);
    });

    it("leaves unchanged values and the record's updated_at alone", async () => {
      const { movie, people, f } = await setup();
      const thing = await createThing(movie.id);
      await setValues(db, T, thing, { [f.title]: "Alien", [f.withPeople]: [people[0]] }, manual());
      const before = await valueRows(thing.id);
      const changed = await transaction(db, async () => {
        const values = await validateValues(db, T, thing, {
          [f.title]: "Alien",
          [f.withPeople]: [people[0]],
        });
        return writeValues(db, T, thing.id, values, manual(5_000));
      });
      expect(changed).toBe(false);
      expect(await valueRows(thing.id)).toEqual(before);
      expect(await updatedAt(thing.id)).toBe(2_000);
    });

    it("refuses a field not of the record's type, naming the record and field", async () => {
      const { movie, person } = await setup();
      const thing = await createThing(movie.id);
      const foreign = person.fieldIds[0];
      await expectSpoorError(validateValues(db, T, thing, { [foreign]: "x" }), "not_found", {
        entity: "thing_field",
        id: foreign,
      });
    });

    it("refuses an invalid value, naming the record and field", async () => {
      const { movie, f } = await setup();
      const thing = await createThing(movie.id);
      await expectSpoorError(
        validateValues(db, T, thing, { [f.title]: "Alien", [f.year]: "1979" }),
        "invalid",
        { entity: "thing", id: thing.id, field: "values", fieldId: f.year, rule: "type" },
      );
    });

    it("requires required fields, counting an empty multi_ref as missing", async () => {
      const { person, movie, f } = await setup();
      const thing = await createThing(movie.id);
      const required = {
        entity: "thing",
        id: thing.id,
        field: "values",
        rule: "required",
      } as const;
      await expectSpoorError(validateValues(db, T, thing, { [f.year]: 1 }), "invalid", {
        ...required,
        fieldId: f.title,
      });
      await setValues(db, T, thing, { [f.title]: "Alien" }, manual());
      // Once stored, a patch need not repeat it, but cannot clear it.
      await expect(validateValues(db, T, thing, { [f.year]: 1 })).resolves.toHaveLength(1);
      await expectSpoorError(validateValues(db, T, thing, { [f.title]: null }), "invalid", {
        ...required,
        fieldId: f.title,
      });

      const group = await createType(
        [
          {
            name: "Members",
            valueType: "multi_ref",
            required: true,
            constraints: { thingTypeId: person.id },
          },
        ],
        "Group",
      );
      const g = await createThing(group.id);
      await expectSpoorError(validateValues(db, T, g, { [group.fieldIds[0]]: [] }), "invalid", {
        fieldId: group.fieldIds[0],
        rule: "required",
      });
    });

    it("refuses references to missing things and things of another type", async () => {
      const { movie, f } = await setup();
      const thing = await createThing(movie.id);
      const missing = newId();
      await expectSpoorError(
        validateValues(db, T, thing, { [f.title]: "Alien", [f.director]: missing }),
        "not_found",
        { entity: "thing", id: missing, fieldId: f.director },
      );

      const other = await createThing(movie.id);
      await setValues(db, T, other, { [f.title]: "Other" }, manual());
      await expectSpoorError(
        validateValues(db, T, thing, { [f.title]: "Alien", [f.withPeople]: [other.id] }),
        "invalid",
        { entity: "thing", id: thing.id, fieldId: f.withPeople, rule: "type" },
      );
    });

    it("drops stored references to a deleted thing, and refuses new ones", async () => {
      const { movie, people, f } = await setup();
      const thing = await createThing(movie.id);
      await setValues(
        db,
        T,
        thing,
        { [f.title]: "Alien", [f.director]: people[0], [f.withPeople]: [people[0]] },
        manual(),
      );
      await db.execute("DELETE FROM things WHERE id = ?", [people[0]]);

      expect(await readValues(db, T, thing)).toEqual({ [f.title]: "Alien" });
      await expectSpoorError(
        validateValues(db, T, thing, { [f.withPeople]: [people[0], people[1]] }),
        "not_found",
        { entity: "thing", id: people[0], fieldId: f.withPeople },
      );
    });

    it("lets the user always win over automated writers", async () => {
      const { movie, f } = await setup();
      const thing = await createThing(movie.id);
      const plugin = (writtenAt: number) => ({ writtenBy: "plugin:tmdb", writtenAt });

      await setValues(db, T, thing, { [f.title]: "Alien" }, manual());
      expect(
        await setValues(db, T, thing, { [f.title]: "ALIEN", [f.year]: 1979 }, plugin(3_000)),
      ).toEqual({ skipped: [f.title] });
      expect(await readValues(db, T, thing)).toEqual({ [f.title]: "Alien", [f.year]: 1979 });

      // A writer overwrites its own values; the user overwrites anyone's.
      await setValues(db, T, thing, { [f.year]: 1980 }, plugin(4_000));
      await setValues(db, T, thing, { [f.year]: 1981 }, manual(5_000));
      expect(await setValues(db, T, thing, { [f.year]: 1982 }, plugin(6_000))).toEqual({
        skipped: [f.year],
      });
      expect((await valueRows(thing.id)).find((r) => r.field_id === f.year)).toMatchObject({
        value_num: 1981,
        written_by: "manual",
        written_at: 5_000,
      });
    });

    it("requires a writer", async () => {
      const { movie, f } = await setup();
      const thing = await createThing(movie.id);
      const values = await validateValues(db, T, thing, { [f.title]: "Alien" });
      await expectSpoorError(
        writeValues(db, T, thing.id, values, { writtenBy: " ", writtenAt: 1 }),
        "invalid",
        { entity: "thing", id: thing.id, field: "writtenBy" },
      );
    });

    it("reads values against the type's fields, as they are now", async () => {
      const { movie, f } = await setup();
      const thing = await createThing(movie.id);
      await setValues(db, T, thing, { [f.title]: "Alien", [f.year]: 1979 }, manual());
      // A constraint added since is not applied to the stored value.
      await updateField(db, T, f.year, { constraints: { min: 2000 } }, 3_000);
      expect(await readValues(db, T, thing)).toEqual({ [f.title]: "Alien", [f.year]: 1979 });
      await deleteField(db, T, f.year);
      expect(await readValues(db, T, thing)).toEqual({ [f.title]: "Alien" });
    });

    it("reads values for a batch of records in a constant number of queries", async () => {
      const { movie, people, f } = await setup();
      const t1 = await createThing(movie.id);
      const t2 = await createThing(movie.id);
      const t3 = await createThing(movie.id);
      await setValues(
        db,
        T,
        t1,
        { [f.title]: "Alien", [f.year]: 1979, [f.withPeople]: [people[1], people[0]] },
        manual(),
      );
      await setValues(db, T, t2, { [f.title]: "Blade Runner" }, manual());

      expect(await readValuesBatch(db, T, [])).toEqual(new Map());

      let queries = 0;
      const countingDb: Database = {
        execute: (sql, params) => db.execute(sql, params),
        query: (sql, params) => {
          queries += 1;
          return db.query(sql, params);
        },
      };
      const batch = await readValuesBatch(countingDb, T, [t1, t2, t3]);
      expect(queries).toBe(2);
      expect(batch.get(t1.id)).toEqual({
        [f.title]: "Alien",
        [f.year]: 1979,
        [f.withPeople]: [people[0], people[1]].sort(),
      });
      expect(batch.get(t2.id)).toEqual({ [f.title]: "Blade Runner" });
      expect(batch.get(t3.id)).toEqual({});
    });
  });
});

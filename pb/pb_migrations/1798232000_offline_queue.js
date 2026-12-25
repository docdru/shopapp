/// <reference path="../pb_data/types.d.ts" />

// For changes made without a connection and sent later:
// events.at: when it happened on the phone. `created` is when the server got
//   it, which can be hours later. Empty for older records: use `created`.
// list_entries.ops: ids of the last changes that added to the entry's
//   quantity, so a change that is sent again (the answer got lost) doesn't
//   count twice.

migrate((app) => {
  const events = app.findCollectionByNameOrId("events");
  events.fields.add(new DateField({ name: "at" }));
  app.save(events);

  const entries = app.findCollectionByNameOrId("list_entries");
  entries.fields.add(new JSONField({ name: "ops", maxSize: 2000 }));
  app.save(entries);
}, (app) => {
  const events = app.findCollectionByNameOrId("events");
  events.fields.removeByName("at");
  app.save(events);

  const entries = app.findCollectionByNameOrId("list_entries");
  entries.fields.removeByName("ops");
  app.save(entries);
});

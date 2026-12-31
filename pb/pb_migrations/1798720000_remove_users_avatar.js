/// <reference path="../pb_data/types.d.ts" />

// Removes the "avatar" file field that PocketBase puts on a new users
// collection. The app never reads or writes it (people have a color).
// Pictures somebody added in the dashboard are lost.

migrate((app) => {
  const users = app.findCollectionByNameOrId("users");
  // Single sign-on would otherwise copy the provider's picture into it.
  users.oauth2.mappedFields.avatarURL = "";
  users.fields.removeByName("avatar");
  app.save(users);
}, (app) => {
  // Brings the field back empty, limited to plain image types.
  const users = app.findCollectionByNameOrId("users");
  users.fields.add(new FileField({
    name: "avatar",
    maxSelect: 1,
    mimeTypes: ["image/jpeg", "image/png", "image/webp"],
  }));
  users.oauth2.mappedFields.avatarURL = "avatar";
  app.save(users);
});

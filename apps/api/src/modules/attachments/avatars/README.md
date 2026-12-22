# modules/attachments/avatars

A user's picture. Not a record's add-on: `AvatarsModule` is listed in
`app.module.ts` beside `AttachmentsModule`. Needs StorageModule.

| Route                                              | Does                                                                                                                        |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `PUT /v1/account/avatar` (multipart, field `file`) | 200 `{ avatarUrl }`; users only, never while impersonating                                                                  |
| `DELETE /v1/account/avatar`                        | 204; the file goes too                                                                                                      |
| `GET /v1/people/{id}/avatar`                       | the image (inline, `private, max-age=300`), streamed by the API; the person, or a member of the tenant you act in; else 404 |

Stored at `accounts/<user id>/avatar/<random>.<ext>` (the picture is the
person's, not a tenant's), its key in `user_avatars`; the change and its audit
entry (`account.avatar-changed`, `account.avatar-removed`) commit together.
PNG, JPEG, WebP, GIF by their bytes (415), at most AVATAR_MAX_MB (413). Stored
as uploaded but for its metadata (EXIF, GPS among it), which is stripped
(modules/images); a file the image processor can't decode is a 415. `AvatarsService.urlsOf(userIds)` and `avatarUrl()` give the
`/v1/people/<id>/avatar?v=…` path a module that lists people shows; it is
`avatarUrl` in `GET /v1/auth/me` and in the access API's users.

The picture's address is in the person's export (`avatar`). With the account
(iam/personal-data) the row goes; its files go with
everything under `accounts/<id>/` (modules/storage).

Variable (`avatars.config.ts`): AVATAR_MAX_MB (2).

Remove: it goes with `pnpm module:remove attachments`. No command takes it
alone: delete this folder, its line in `app.module.ts` and its use in
`modules/people`; `pnpm db:generate` then writes a drop of `user_avatars`.

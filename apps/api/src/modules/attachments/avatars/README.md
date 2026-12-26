# Avatars

A user's picture. It is not an add-on for records: `AvatarsModule` is listed in `app.module.ts` beside `AttachmentsModule`.

## What it does

- **Set or remove your picture.** PNG, JPEG, WebP or GIF, recognized by their bytes.
- **Metadata is stripped**, location included. Otherwise the file is stored as uploaded.
- **Seen by members** of a tenant you belong to.

## Use it

It needs `StorageModule`. A module that lists people asks `AvatarsService.urlsOf(userIds)` for each person's `avatarUrl`. That path (`/v1/people/<id>/avatar?v=…`) is also `avatarUrl` in `GET /v1/auth/me` and in the access API's users. A new picture gets a new `v`.

```bash
curl -X PUT https://app.example.com/v1/account/avatar \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@me.png
```

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `PUT /v1/account/avatar` | users, never while impersonating | multipart field `file`, 200 `{ avatarUrl }`. 403 `not_while_impersonating`, 413, 415 |
| `DELETE /v1/account/avatar` | users, never while impersonating | 204; the file goes too |
| `GET /v1/people/{id}/avatar` | the person, or a member of your tenant | the image, inline, `private, max-age=300`. Else 404 |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `AVATAR_MAX_MB` | `2` | Largest picture (413 past it). |

## Limits

- No SVG, HEIC or AVIF. A file the image processor cannot decode is a 415.
- The change and its audit entry (`account.avatar-changed`, `account.avatar-removed`) commit together.
- Files are stored under `accounts/<user id>/avatar/`: a picture belongs to the person, not to a tenant. The key is in `user_avatars`.
- The picture's address is in the person's data export (`avatar`). With the account, the row and the files go.

## Remove it

It goes with `pnpm module:remove attachments`. No command takes it alone. To do that, delete this folder, its line in `app.module.ts` and its use in `modules/people`. Then `pnpm db:generate` writes a drop of `user_avatars`.

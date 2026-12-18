# Publish a permanent link

`chronozarr publish` copies a store to cloud storage in your own account, checks that a browser can read it, and prints a viewer link. The link keeps working when your computer is off.

You need four things:

1. A bucket, or an Azure container. The command does not create one.
2. Credentials that can write to it.
3. A public address for it: the bucket itself, readable by anyone, or a CDN or custom domain in front of it.
4. A CORS rule that lets the viewer page read it. `--apply-cors` adds the rule.

Anyone with the link can read the store, and each view downloads the data it needs. Storage, request and transfer charges depend on your provider and plan. chronozarr.org serves the viewer page and stores no data. See [Private stores](private.md) for restricted access, or [Share a temporary link](share.md) for a link served from your computer.

## Choose a provider

| Provider | Destination | Extra | Public address | Set up the bucket |
|---|---|---|---|---|
| Amazon S3 | `s3://BUCKET/PREFIX` | `publish` | `https://BUCKET.s3.REGION.amazonaws.com/PREFIX`, or a CloudFront address | [Public bucket](hosting-providers.md#amazon-s3-public-bucket) or [with CloudFront](hosting-providers.md#amazon-s3-with-cloudfront) |
| Cloudflare R2 | `s3://BUCKET/PREFIX` and `--endpoint-url` | `publish` | A custom domain, or the bucket's `r2.dev` address. Always given as `--public-url` | [Cloudflare R2](hosting-providers.md#cloudflare-r2) |
| Google Cloud Storage | `gs://BUCKET/PREFIX` | `publish-gcs` | `https://storage.googleapis.com/BUCKET/PREFIX` | [Google Cloud Storage](hosting-providers.md#google-cloud-storage) |
| Azure Blob Storage | `az://ACCOUNT/CONTAINER/PREFIX` | `publish-azure` | `https://ACCOUNT.blob.core.windows.net/CONTAINER/PREFIX` | [Azure Blob Storage](hosting-providers.md#azure-blob-storage) |

For another static host, such as Source Cooperative or a university web server, see [Hosting recipes](hosting-providers.md).

## Publish

1. Install the extra for your provider. With `uv tool install`, list every extra that you use:

   ```bash
   uv tool install --python 3.13 'chronozarr[geo,publish]==0.5.3'
   ```

2. Sign in to the provider. The command uses the provider's usual credentials:

   | Provider | Credentials |
   |---|---|
   | Amazon S3 | `aws configure`, `aws sso login`, the `AWS_*` variables or an instance role. `--profile` picks a profile |
   | Cloudflare R2 | An R2 API token as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or a profile. A token with admin permission can also set CORS |
   | Google Cloud Storage | `gcloud auth application-default login`, or `GOOGLE_APPLICATION_CREDENTIALS` |
   | Azure Blob Storage | `az login`, a service principal in `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_CLIENT_SECRET`, or `AZURE_STORAGE_CONNECTION_STRING` |

3. Make the bucket readable. Follow the recipe for your provider in the table above. `publish` never changes who can read a bucket.

4. Check the plan. A dry run prints what would be uploaded and what the prefix holds, and uploads nothing:

   ```bash
   chronozarr publish my_store --destination s3://my-bucket/my_store-v1 --apply-cors --dry-run
   ```

5. Publish:

   ```bash
   chronozarr publish my_store --destination s3://my-bucket/my_store-v1 --apply-cors
   ```

Use a new prefix, such as `my_store-v2`, for every new version of a store. A prefix that holds other files is refused.

## What you see

After uploading, the command checks the public address as a browser would and prints the viewer link. A shortened run:

```text
store        my_store (conforms to chronozarr 0.3.0)
destination  s3://my-bucket/my_store-v1 via AWS S3, region us-east-1
public URL   https://my-bucket.s3.us-east-1.amazonaws.com/my_store-v1 (derived from the AWS S3 endpoint; pass --public-url for a CDN or custom domain; checked after the upload)
objects      51 objects, 46,149,689 bytes
...
chronozarr doctor https://my-bucket.s3.us-east-1.amazonaws.com/my_store-v1
[ ok ] root zarr.json                  200, 17,214 bytes in 5 ms, chronozarr 0.3.0
[ ok ] CORS on zarr.json               Access-Control-Allow-Origin allows https://chronozarr.org
...
[ ok ] decode level 0                  cell (1,1) t=0 and t=5 in 27 ms; plain-Zarr pixel at t=0 matches
11 ok, 3 info, 0 warning(s), 0 failure(s)

added the viewer CORS rule after the bucket's 0 existing rule(s)

verified. Open the store in the viewer:

  https://chronozarr.org/demo/?store=https%3A%2F%2Fmy-bucket.s3.us-east-1.amazonaws.com%2Fmy_store-v1
```

Open the link, choose the view that you want to show, and click Copy link. The copied link also holds the date, the product and the map view. `chronozarr link URL` prints a link with a chosen date, product, colormap and place from the command line; see [Choose a date and a place](viewer.md#choose-a-date-and-a-place).

## Provider examples

```bash
# Amazon S3 behind CloudFront: the bucket stays private, so give the distribution's address.
chronozarr publish my_store \
  --destination s3://my-bucket/aoi/store-v1 \
  --public-url https://d111111abcdef8.cloudfront.net/aoi/store-v1 \
  --profile research

# Cloudflare R2. The endpoint is for uploads only, so --public-url is required.
chronozarr publish my_store \
  --destination s3://my-bucket/aoi/store-v1 \
  --endpoint-url https://<account id>.r2.cloudflarestorage.com \
  --public-url https://data.example.com/aoi/store-v1

# Google Cloud Storage. The public address is https://storage.googleapis.com/my-bucket/aoi/store-v1.
chronozarr publish my_store --destination gs://my-bucket/aoi/store-v1 --apply-cors

# Azure Blob Storage: account, container, prefix.
chronozarr publish my_store --destination az://myaccount/stores/aoi/store-v1 --apply-cors
```

`--profile`, `--endpoint-url` and `--region` are S3 options. The command rejects them with a `gs://` or `az://` destination.

## The destination and the public URL

A published store has two addresses:

| | Destination | Public URL |
|---|---|---|
| Form | `s3://BUCKET/PREFIX`, `gs://BUCKET/PREFIX` or `az://ACCOUNT/CONTAINER/PREFIX` | `https://HOST/PREFIX` |
| Used by | the upload, with your credentials | browsers and the viewer link |
| Source | `--destination` | `--public-url`, or the bucket's own HTTPS address |

The bucket's own address serves objects only when the bucket allows anonymous reads. For a private bucket behind a CDN, pass the CDN's address as `--public-url`. R2 has no default: its storage endpoint needs credentials, so give the custom domain or the `r2.dev` address. The command never uses `storage.cloud.google.com`, because that host needs a Google sign-in and does not answer CORS.

The public URL must be suitable for a shared link. The command rejects `s3://` addresses and URLs containing a login, signed query or fragment.

## When a check fails

The objects stay in the bucket, no link is printed, and the exit status is 1. Fix the cause and run the same command again: it skips the objects already stored.

| What the checks say | Cause and fix |
|---|---|
| `root zarr.json ... HTTP 403` | The bucket is not readable by anyone. Follow the recipe for your provider, or pass a CDN address as `--public-url` |
| `root zarr.json ... HTTP 404` | The public URL does not point at the store. It must be the folder that holds the root `zarr.json` |
| `CORS on zarr.json` and two more CORS lines fail | The bucket has no CORS rule for the viewer. Add `--apply-cors`. Behind a CDN, set CORS on the CDN |
| `validate` fails with HTTP 403 | The host answers `403` for a file that does not exist. On S3, grant `s3:ListBucket` as in the recipes, so it answers `404` |
| `no credentials found`, `Unable to locate credentials`, or access denied | The credentials are missing or cannot write to the bucket. See step 2 |
| `bucket ... was not found` | Create the bucket first, or check its name and `--endpoint-url` |
| `--public-url is required` | The destination is an R2 or other S3-compatible endpoint. Give the custom domain or `r2.dev` address |

`chronozarr doctor URL` runs the same checks at any time. [Requirements and checks](hosting-requirements.md#checklist) explains each one.

## What the command does

1. Validates the store, as `chronozarr validate` does. A store that fails is not uploaded.
2. Prints the plan: destination, public URL, object count, bytes, the four upload phases and the cache headers.
3. Lists the prefix. A prefix that holds only objects identical to the store (same size and MD5) is an interrupted upload, and the command resumes it. A prefix that holds any other object is refused. A missing checksum or an opaque ETag, such as a multipart S3 ETag, prevents the command from verifying a match. Use a fresh prefix in that case. If you published the store and then appended to it, use `--update` ([Publishing an append](append.md#publishing-an-append)). `--overwrite` replaces objects whose content differs or could not be verified. It never deletes, and it leaves a one-year cached copy stale for readers that already loaded it.
4. Uploads in four phases: data chunks, then the time and volatility chunks, then the group and array `zarr.json` files, then the root `zarr.json`. A phase starts after the previous one is fully stored. If an upload fails, the command stops with no root `zarr.json` in the bucket and names the failing key. boto3 and the Azure client retry each request up to five times. The Google client retries transient errors with its default policy.
5. Runs the doctor checks against the public URL, with `Origin: https://chronozarr.org`.
6. Prints `https://chronozarr.org/demo/?store=<URL-encoded public URL>` only when no check failed. Warnings are printed and do not block the link.

The upload count is the store's file count. A store writes every chunk, including chunks that hold only the fill value, so a store that is mostly empty has many small objects: 4,155 files for an 8192 by 4096 store of 24 timesteps whose cells are 69 % empty. Encoded with `--shard`, the same store has 564 files, and a viewer then makes one small range read for each empty chunk it shows ([measurements](evidence.md#every-chunk-written-2026-10-20)).

Cache headers follow the [cache classes](append.md#cache-classes). Every `zarr.json`, each level's `time/c/0` and the `volatility` chunks get `public, max-age=300`. Every other object gets `public, max-age=31536000, immutable`. The command does not mark the last shard of a sharded store as short-lived, so `--update` refuses a sharded append that rewrites a trailing shard.

## CORS and public access

- The command reads the bucket's CORS rules only when the doctor reports a CORS failure. Without `--apply-cors` it prints the rule the viewer needs and the number of rules that exist, and changes nothing.
- With `--apply-cors` it writes the existing rules unchanged, in their order, followed by the viewer rule, and runs the checks again. Putting the new rule last means that no request an existing rule answers today changes its answer. If an earlier rule already matches the viewer's requests without the headers it needs, the checks still fail, and you merge the rules by hand.
- Google Cloud Storage keeps CORS on the bucket as a list of rules. The viewer rule is the one in [Google Cloud Storage](hosting-providers.md#google-cloud-storage).
- Azure keeps CORS on the Blob service of the storage account. One rule list applies to every container in the account. Azure allows five rules, and the command refuses to write a sixth. Reading and writing the list needs the Storage Account Contributor role, or an account key in `AZURE_STORAGE_CONNECTION_STRING`.
- S3 CORS needs `s3:GetBucketCORS` and `s3:PutBucketCORS`. An R2 token with Object Read and Write cannot manage CORS. Use a token with admin permission, or set the rule with wrangler ([Cloudflare R2](hosting-providers.md#cloudflare-r2)).
- Behind CloudFront, CORS comes from the response headers policy ([Amazon S3 with CloudFront](hosting-providers.md#amazon-s3-with-cloudfront)). The bucket's CORS rules are not what the checks see.
- The command never changes a bucket's public access settings, bucket policy, IAM bindings, custom domains or cache rules. Setting CORS does not make private objects readable.

## Exact pixel history snapshots

The `exact-pixel-history-v1` storage profile is for native-resolution, single-pixel
time series. Prepare it explicitly from a local store with a cell edge that is a
multiple of 32 pixels and at most 512 pixels.

```sh
chronozarr prepare-history my_store snapshots/2026-12-10
```

The command creates a new directory containing `store.zarr` and a separate
`history` directory. The ordinary Zarr v3 arrays in `store.zarr` are authoritative
and can be read with Zarr or xarray. The native values and validity use standard
Zarr shards with 32 × 32 Zstd chunks. The index stores byte ranges in 16-date
pages and keeps a receipt for each spatial shard location. It does not duplicate
raster samples. Append, correct values, or change band roles in the source store,
then prepare a new snapshot at a fresh path. Finish direct Zarr writes before
preparing the snapshot. For a sharded source, regenerate the source from the
corrected data if a direct edit invalidated its shard-length hints.

The JavaScript `chronozarr/history` export provides the opt-in point read. For
local testing, use the printed manifest digest. For a hosted snapshot, get the
digest of the final, provider-bound manifest from trusted publication configuration.

```js
import { readPixelHistory } from 'chronozarr/history';

const { values, validity } = await readPixelHistory(storeUrl, x, y, {
  indexUrl, manifestSha256, bands: [0, 2], dates: [3, 0, 1],
});
```

`x` and `y` are zero-based native pixel offsets. `values` is a typed array of
stored samples in date-major order. `validity` carries the mask value for each
requested date, or is `null` for a store without a separate mask. Bands and dates
default to all bands and all dates, in store order. With the index options
omitted, the method reads the ordinary Zarr arrays.

When supplying an index, use the immutable URL of that exact generation for
`storeUrl`. The index binds the root and array metadata to the published
snapshot. A range is accepted only with the pinned strong ETag and the exact byte
interval and object length. When the range cannot be verified, the reader can
check the whole object's SHA-256 and recover the same Zarr packet. An unavailable
index can fall back to the ordinary arrays at the same immutable URL.

The local preparation step works offline. Before serving accelerated histories,
[qualify the publishing contract](hosting-requirements.md#qualify-an-exact-history-host)
on a private fixture. Use fresh generation prefixes.

In a hosted viewer catalog, set the entry's `url` to the immutable
`store.zarr` URL. Add `history.indexUrl` for its history directory and
`history.manifestSha256` for the verified manifest digest. The viewer checks
the manifest against the root it opened and uses the index for native
single-pixel charts. The 3×3 water-fraction calculation reads the Zarr cells.
Use the canonical Zarr URL in shared links.

### Exact overview histories

To accelerate single-pixel charts at overview zooms, build a separate index for
the existing immutable Zarr generation. Select individual levels with `--level`
or omit it to index all overview levels.

```sh
chronozarr prepare-overview-history snapshots/2026-12-10/store.zarr overview-history \
  --store-url https://data.example.org/snapshots/2026-12-10/store.zarr/ --level 2
```

The command packs the stored overview values, validity, and observation counts
into 32 × 32 Zstd packets spanning up to 16 dates. The index keeps a receipt
for each spatial region and a directory for each 16-date page. It stores a
second copy of the selected overview values. The viewer verifies the SHA-256 of
the manifest, directories, and full packets. It reads the canonical overview
cells if an index request times out after ten seconds or if the index or a packet
is unavailable or fails verification.

Set the catalog entry's `overviewHistory.indexUrl` to the published index
directory and `overviewHistory.manifestSha256` to the printed digest. When you
index selected levels, list them in `overviewHistory.levels`, for example `[2]`
for the command above. The viewer goes straight to Zarr for levels outside that
list. Pair the descriptor with the same `url` used to build it. Use a queryless
canonical URL with the generation identity in its path. For authenticated reads,
apply credentials through the reader's fetch implementation. After an append or
a historical correction, use a fresh generation URL and build a new index.

[Qualify the overview publishing contract](hosting-requirements.md#qualify-an-overview-history-host)
before switching the catalog.

## Next

- [Append timesteps](append.md) to a published store, then `publish --update`.
- [Embed the viewer](embedding.md) in your own page.
- [Advanced hosting](hosting.md): manual uploads, other hosts and the requirements behind each check.

- Workspace has a new read tool, `read_image`. A program takes a PNG, JPEG, GIF or WebP file of at most 4 MiB,
  passes its exact bytes to another tool with `readFile(file, "base64")`, or returns it so the model sees it when it is at most 3,750,000
  bytes. A larger file is read and not shown (#287).
- `read` on such a file with a NUL byte now names `read_image` in its `binary` error.

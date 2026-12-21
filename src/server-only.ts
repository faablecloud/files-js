// What a browser bundle gets instead of the SDK. It exports nothing on
// purpose: importing put from here fails the build.
throw new Error(
  '@faable/files runs on the server: it uses the store token, which must never reach a browser.'
)
export {}

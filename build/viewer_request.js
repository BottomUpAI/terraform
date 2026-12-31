// CloudFront viewer-request function for the build bot's sites (runtime: cloudfront-js-2.0).
//
// One distribution serves every build. The host names the build, and the
// build's files sit under that name in the bucket:
//
//   tide-clock.build.bitterbridge.net/        -> /tide-clock/index.html
//   tide-clock.build.bitterbridge.net/about   -> /tide-clock/about/index.html
//   tide-clock.build.bitterbridge.net/app.js  -> /tide-clock/app.js
//
// Names are what the builder allows: 2-32 of a-z, 0-9 and inner hyphens.
// Any other host gets a 404 here, without reaching the bucket.
var HOST = /^([a-z0-9][a-z0-9-]{0,30}[a-z0-9])\.build\.bitterbridge\.net$/;

function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  var match = HOST.exec(host);
  if (!match) {
    return { statusCode: 404, statusDescription: "Not Found" };
  }

  // The interview page (platform/src/interview.mjs): the sign-in comes back to "/", which goes on to the link that was open.
  // That host serves no files at all: nothing a build could ever put there runs on the page's origin.
  if (match[1] === "interview") {
    if (request.uri === "/") return { statusCode: 302, statusDescription: "Found", headers: { location: { value: "/_platform/v1/interview/resume" } } };
    return { statusCode: 404, statusDescription: "Not Found" };
  }

  var uri = request.uri;
  if (uri.endsWith("/")) {
    uri = uri + "index.html";
  } else if (uri.split("/").pop().indexOf(".") === -1) {
    uri = uri + "/index.html";
  }
  request.uri = "/" + match[1] + uri;
  return request;
}

// CloudFront viewer-request function for /_platform/* (runtime: cloudfront-js-2.0).
//
// The platform behind this path serves every app. The host names the app:
//
//   night-shift.build.bitterbridge.net/_platform/v1/me -> x-akmon-app: night-shift
//
// The function sets x-akmon-app from the host and drops any value the client
// sent. It also drops any client x-origin-verify, so a caller can't supply the
// origin secret (CloudFront adds the real one itself). The URI and query are
// left as they are. Any other host gets a 404 here.
var HOST = /^([a-z0-9][a-z0-9-]{0,30}[a-z0-9])\.build\.bitterbridge\.net$/;

function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  var match = HOST.exec(host);
  if (!match) {
    return { statusCode: 404, statusDescription: "Not Found" };
  }

  delete request.headers["x-akmon-app"];
  delete request.headers["x-origin-verify"];
  request.headers["x-akmon-app"] = { value: match[1] };
  return request;
}

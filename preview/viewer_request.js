// CloudFront viewer-request function for PR previews (runtime: cloudfront-js-2.0).
//
// One distribution serves every preview. The host names the pull request and
// the site, and picks the bucket prefix the workflow uploaded it to:
//
//   pr-82.preview.bottomuplabs.ai            -> /pr-82/apex/...
//   pr-82-blog.preview.bottomuplabs.ai       -> /pr-82/blog/...
//   pr-82-wiki.preview.bottomuplabs.ai       -> /pr-82/wiki/...
//   pr-82-notebooks.preview.bottomuplabs.ai  -> /pr-82/notebooks/...
//
// (One label per host, so the one wildcard certificate covers them all.)
// Directory-style URLs are rewritten to their index.html, as on the live sites.
// Any other host gets a 404 here, without reaching the bucket.
var HOST = /^pr-([1-9][0-9]{0,5})(-blog|-wiki|-notebooks)?\.preview\.bottomuplabs\.ai$/;

function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : "";
  var match = HOST.exec(host);
  if (!match) {
    return { statusCode: 404, statusDescription: "Not Found" };
  }
  var site = match[2] ? match[2].slice(1) : "apex";

  var uri = request.uri;
  if (uri.endsWith("/")) {
    uri = uri + "index.html";
  } else if (uri.split("/").pop().indexOf(".") === -1) {
    uri = uri + "/index.html";
  }
  request.uri = "/pr-" + match[1] + "/" + site + uri;
  return request;
}

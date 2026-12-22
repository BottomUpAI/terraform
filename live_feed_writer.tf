# The key for jobs that publish small JSON snapshots the home page reads. The
# user may put objects under live/v1/ in the apex bucket and do nothing else.
# No access key lives in Terraform (it would sit in state); it is minted by hand
# after apply.
resource "aws_iam_user" "live_feed_writer" {
  name = "live-feed-writer"

  tags = {
    purpose = "bottomuplabs.ai live snapshots"
    owner   = "castellan"
  }
}

resource "aws_iam_user_policy" "live_feed_writer" {
  name = "live-v1"
  user = aws_iam_user.live_feed_writer.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["s3:PutObject"]
      Resource = "${module.site.bucket_arn}/live/v1/*"
    }]
  })
}

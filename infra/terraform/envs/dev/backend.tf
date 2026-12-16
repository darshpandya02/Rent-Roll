# State is local by default. For shared state, create the bucket once
# (versioning on), uncomment this block and run `terraform init -migrate-state`.
# S3 native locking (use_lockfile) needs Terraform >= 1.10; no DynamoDB table.
#
# terraform {
#   backend "s3" {
#     bucket       = "rent-roll-terraform-state-ACCOUNT_ID"
#     key          = "envs/dev/terraform.tfstate"
#     region       = "us-east-1"
#     encrypt      = true
#     use_lockfile = true
#   }
# }

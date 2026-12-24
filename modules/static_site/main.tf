terraform {
  required_version = ">= 1.9.0" # variable validation may refer to other variables
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.50.0"
    }
  }
}

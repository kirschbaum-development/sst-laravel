![SST Laravel](images/banner.png "SST Laravel")

SST Laravel makes it easy to deploy secure, reliable, and scalable Laravel applications to AWS using all the best practices. It's an extension of [SST](https://sst.dev), which means you get all the power and features of using a good IaC which runs on top of Pulumi.

Secure defaults, support for auto-scaling, role-based permissions with no access keys hanging around, and deployments with health checks and automatic rollbacks are built in.

Define your web service, queue workers, scheduler, Reverb, and linked AWS resources in code. SST Laravel builds the Docker images and deploys the infrastructure for you.

It deploys [Laravel Rust](https://laravel.com/rust) and [Laravel Go](https://laravel.com/go) apps too, with `type: "rust"` or `type: "go"`. This is experimental: see [Laravel Rust](docs/rust.md) and [Laravel Go](docs/go.md).

![SST Laravel infrastructure: your Laravel app on Fargate, a load balancer, linked resources, and your AWS account](images/infrastructure.png)

## Documentation

Installation, configuration, deployment, and troubleshooting are covered in the [documentation](https://docs.kirschbaumdevelopment.com/projects/sst-laravel/). Start here:

- [Getting started](https://docs.kirschbaumdevelopment.com/projects/sst-laravel/reference/docs/getting-started/)
- [Onboard your agent](https://docs.kirschbaumdevelopment.com/projects/sst-laravel/onboard-your-agent/)
- [API reference](https://docs.kirschbaumdevelopment.com/projects/sst-laravel/reference/docs/api/)

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for what changed in each release.

## Contributing

If you're using AI tools, please read our [AI policy](AI_POLICY.md) before creating an issue or pull request.

## Security

If you discover any security related issues, please email security@kirschbaumdevelopment.com instead of using the issue tracker.

## Sponsorship

Development of this package is sponsored by Kirschbaum Development Group, a developer driven company focused on problem solving, team building, and community. Learn more [about us](https://kirschbaumdevelopment.com) or [join us](https://careers.kirschbaumdevelopment.com)!

## License

The MIT License (MIT).

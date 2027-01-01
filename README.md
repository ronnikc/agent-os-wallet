# Agent OS Wallet

A Chrome wallet for people and their AI agents. The owner sets the limits, the agent asks to pay, and the keys stay in the wallet. It is based on the [Concordium Browser Wallet](https://github.com/Concordium/concordium-browser-wallet) and its full history is kept here. It is not a Concordium release. See the [changelog](./packages/browser-wallet/CHANGELOG.md) for the differences and the [install guide](./packages/browser-wallet/agent-companion/INSTALL.md).

It consists of these packages:

-   [browser-wallet](./packages/browser-wallet) is the actual extension installed in chrome.
-   [browser-wallet-api](./packages/browser-wallet-api) is the API injected into web pages, allowing easy integration with the extension.
-   [browser-wallet-api-helpers](./packages/browser-wallet-api-helpers) is types and helper methods associated with the browser wallet api, which can be installed in projects that want to utilize the browser wallet API. This is published as a package on NPM as [@concordium/browser-wallet-api-helpers](https://www.npmjs.com/package/@concordium/browser-wallet-api-helpers).
-   [browser-wallet-message-hub](./packages/browser-wallet-message-hub) is utilities used for internal communication between the separate contexts in the chrome extension.

-   [examples](./examples), a collection of example dapps that can be used with the browser wallet.

## Installing

### Prerequisites

-   Node.js version 22.24.0
-   Typescript installed globally `npm -g install typescript` (Used for running the post install script of wallet-common-helpers during `yarn install`)
-   Yarn installed globally `npm -g install yarn` (The repository embeds yarn 3.2.0, but needs a global version for easy usage)

### Setup

-   Clone repository
-   Install dependencies by running `yarn install`
-   Build concordium api helpers by running `yarn build:api-helpers` (The wallet and examples require this package to be built, before they can be built)

The primary package is the [browser-wallet](./packages/browser-wallet) package, which builds the final artifact. To built it locally:

-   Run `yarn build:(dev|prod)` (Note these are global commands and can be run from anywhere in the repository)

Please check out the [README for that package](.packages/browser-wallet/README.md), for more information, including how to install this unpacked version.
To package the extension for testers, see [Package a test build](./packages/browser-wallet/agent-companion/README.md#package-a-test-build).

## Development and building packages

Documentation for building, running a development workflow, and other processes specific to each package can be found in the README for the respective package.

There is also the `yarn build:all` command availabe which can be run after installing the dependencies, to build the wallet and all examples.

## Generating license attributions

From the base directory run:

```
yarn generate-disclaimer
```

You must manually remove the internal license dependencies before publishing it to the documentation in https://github.com/Concordium/concordium.github.io.

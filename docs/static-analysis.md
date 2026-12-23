# Static analysis quality gate

A reusable workflow, `.github/workflows/sonar.yml`, called from the Monorepo CI
workflow, runs SonarCloud or SonarQube analysis over the web app, SDK, relay and
contracts. Workflow files are reserved for maintainers, so this change ships the
scripts and docs only; the workflow files to add are listed at the end. The job fails if the server's quality gate fails, or if new code is not rated **A**
for both security and maintainability (`docs/devops/sonar/sonar_gate.sh`).

Setup needed from a maintainer (the gate is not active until this is done):

0. Copy `docs/devops/sonar/sonar-project.properties` to the repository root (the
   scanner reads it from there; files outside the documented folders are not
   accepted in contributor PRs) and add the workflow files given under "Workflow files to add" below.
1. Create the project and check `sonar.projectKey` / `sonar.organization` in
   `sonar-project.properties`. Turn off automatic analysis in SonarCloud.
2. Add the `SONAR_TOKEN` repository secret. For self-hosted SonarQube also set
   the `SONAR_HOST_URL` repository variable.
3. In branch protection for `develop` and `main`, require the check
   "Static Analysis / SonarQube Quality Gate". This is what blocks merging.
4. In the server's quality gate, keep or add the conditions that security rating
   and maintainability rating on new code are A. Set the gate for duplication
   and complexity there as needed.

Without the token the job passes with a warning. Pull requests from forks never
receive secrets, so they are not analysed; a maintainer can push the branch to
this repository to scan it.

Offline tests for the rating check: `docs/devops/sonar/test_sonar_gate.sh`.

## Workflow files to add

Add `.github/workflows/sonar.yml`:

```yaml
# Static analysis with SonarCloud / SonarQube and a quality gate.
# Called from ci.yml. Needs the SONAR_TOKEN repository secret; without it (and
# on pull requests from forks, which never receive secrets) the scan is skipped
# with a warning. Set the SONAR_HOST_URL repository variable for a self-hosted
# SonarQube server.
name: Static Analysis

on:
  workflow_call:
    secrets:
      SONAR_TOKEN:
        required: false

permissions:
  contents: read

jobs:
  sonar:
    name: SonarQube Quality Gate
    runs-on: ubuntu-latest
    timeout-minutes: 20
    env:
      SONAR_HOST_URL: ${{ vars.SONAR_HOST_URL || 'https://sonarcloud.io' }}
      HAS_SONAR_TOKEN: ${{ secrets.SONAR_TOKEN != '' }}
    steps:
      - name: Report skipped analysis
        if: env.HAS_SONAR_TOKEN != 'true'
        run: echo "::warning::SONAR_TOKEN is not available, static analysis was skipped."

      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        if: env.HAS_SONAR_TOKEN == 'true'
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Scan and wait for the quality gate
        if: env.HAS_SONAR_TOKEN == 'true'
        uses: SonarSource/sonarqube-scan-action@df8fcbf68e4d0aa897a60b23717c13dec6bfe079 # v9.0.0
        env:
          SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}
        with:
          args: -Dsonar.qualitygate.wait=true

      - name: Require A ratings for security and maintainability
        if: env.HAS_SONAR_TOKEN == 'true'
        env:
          SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}
          PR_NUMBER: ${{ github.event.pull_request.number }}
          BRANCH_NAME: ${{ github.ref_name }}
        run: docs/devops/sonar/sonar_gate.sh
```

And append this job to `.github/workflows/ci.yml`:

```yaml
  static-analysis:
    name: Static Analysis
    permissions:
      contents: read
    uses: ./.github/workflows/sonar.yml
    secrets:
      SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}
```

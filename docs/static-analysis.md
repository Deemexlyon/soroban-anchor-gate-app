# Static analysis quality gate

`.github/workflows/sonar.yml`, called from the Monorepo CI workflow, runs
SonarCloud or SonarQube analysis over the web app, SDK, relay and contracts. The
job fails if the server's quality gate fails, or if new code is not rated **A**
for both security and maintainability (`scripts/sonar_gate.sh`).

Setup needed from a maintainer (the gate is not active until this is done):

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

Offline tests for the rating check: `scripts/test_sonar_gate.sh`.

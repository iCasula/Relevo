import Foundation

/// Representative agent reply used to check the renderer on both platforms.
public enum MarkdownSample {
    public static let text = """
    ## Audit of `proclubs-ios`

    I've reviewed the project. **Summary**: it builds, but there are *three* things to fix.

    ### Findings

    | Area | Status | Priority |
    |---|:---:|---:|
    | Security: `.p8` key in the repo | ❌ | High |
    | Logging with `print` | ⚠️ | Medium |
    | UI tests | ✅ | — |

    1. **Move the key** out of the repository
       (for example to `~/.appstoreconnect/private_keys`).
    2. Replace `print` with `os.Logger`:
       - in `NetworkClient.swift`
       - in `PaywallViewModel.swift`
    3. Check the [changelog](https://example.com/changelog).

    - [x] Builds in Release
    - [ ] Upload a build to TestFlight

    > Note: I haven't touched anything without your permission.
    > You can ask me to apply it.

    ---

    ```swift
    let logger = Logger(subsystem: "app.proclubs", category: "network")
    logger.debug("GET \\(url, privacy: .public)")
    ```
    """
}

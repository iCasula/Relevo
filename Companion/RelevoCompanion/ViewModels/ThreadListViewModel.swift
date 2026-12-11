import Foundation
import Observation
import RelevoProtocol

@Observable
final class ThreadListViewModel {
    struct ProjectSection: Identifiable {
        let project: RemoteProject
        /// Threads that aren't in a team.
        let threads: [RemoteThreadSummary]
        /// Its teams, each with its members' threads in the team's order (orchestrator first).
        var teams: [TeamSection] = []
        var id: UUID { project.id }
    }

    struct TeamSection: Identifiable {
        let team: RemoteTeam
        let threads: [RemoteThreadSummary]
        var id: String { team.id }
    }

    let client: CompanionClient
    var searchText = ""
    var path: [UUID] = []
    private(set) var creatingIn: UUID?
    /// The list shows what you hid as well (dimmed). Kept between launches.
    var showHidden = UserDefaults.standard.bool(forKey: "showHidden") {
        didSet { UserDefaults.standard.set(showHidden, forKey: "showHidden") }
    }

    init(client: CompanionClient) {
        self.client = client
    }

    /// Hidden by you, itself or with its project.
    func isHidden(_ thread: RemoteThreadSummary) -> Bool {
        thread.hidden == true || client.project(thread.projectId)?.hidden == true
    }

    /// What you hid stays out of the list unless you ask to see it, you search for it, or it needs you.
    private func listed(_ thread: RemoteThreadSummary, searching: Bool) -> Bool {
        showHidden || searching || !isHidden(thread) || thread.attention != nil || thread.needsApproval
    }

    /// Hidden projects (with threads) and hidden threads outside them.
    var hiddenCount: Int {
        guard let snapshot = client.snapshot else { return 0 }
        let hiddenProjects = Set(snapshot.projects.filter { $0.hidden == true }.map(\.id))
        return snapshot.projects.filter { p in hiddenProjects.contains(p.id) && snapshot.threads.contains { $0.projectId == p.id } }.count
            + snapshot.threads.filter { $0.hidden == true && !hiddenProjects.contains($0.projectId) }.count
    }

    func setHidden(_ thread: RemoteThreadSummary, _ hidden: Bool) {
        client.send(.setThreadHidden(threadId: thread.id, hidden: hidden))
    }

    func setHidden(_ project: RemoteProject, _ hidden: Bool) {
        client.send(.setProjectHidden(projectId: project.id, hidden: hidden))
    }

    var projects: [RemoteProject] { client.snapshot?.projects ?? [] }
    var hasSnapshot: Bool { client.snapshot != nil }

    /// Projects with their threads, newest first; when searching, only matching threads.
    var sections: [ProjectSection] {
        guard let snapshot = client.snapshot else { return [] }
        let query = searchText.trimmingCharacters(in: .whitespaces)
        return snapshot.projects.compactMap { project in
            var threads = snapshot.threads.filter { $0.projectId == project.id && listed($0, searching: !query.isEmpty) }
            if !query.isEmpty {
                threads = threads.filter {
                    $0.title.localizedStandardContains(query) || ($0.preview?.localizedStandardContains(query) ?? false)
                        || ($0.team?.name.localizedStandardContains(query) ?? false)
                }
            }
            // A project without threads isn't listed (you start one there from “New thread in…”).
            if threads.isEmpty { return nil }
            // Newest first, unless you dragged them into your own order (see `sortedForList`).
            let ordered = threads.sortedForList()
            let place = Dictionary(uniqueKeysWithValues: ordered.enumerated().map { ($1.id, $0) })
            // A team's threads go together under the team, the team where its first one would be.
            let teams = (snapshot.hostTeams ?? []).filter { $0.projectId == project.id }.compactMap { team -> TeamSection? in
                let members = team.members.compactMap { m in threads.first { $0.id == m.threadId } }
                return members.isEmpty ? nil : TeamSection(team: team, threads: members)
            }.sorted { ($0.threads.compactMap { place[$0.id] }.min() ?? .max) < ($1.threads.compactMap { place[$0.id] }.min() ?? .max) }
            let inTeams = Set(teams.flatMap { $0.threads.map(\.id) })
            return ProjectSection(project: project, threads: ordered.filter { !inTeams.contains($0.id) }, teams: teams)
        }
    }

    var runningCount: Int { client.snapshot?.threads.filter(\.isRunning).count ?? 0 }

    // MARK: - Your own order

    /// Threads can be dragged into your own order (hosts with «threadOrder»), but not while searching.
    var canReorder: Bool { client.ordersThreads && client.isConnected && searchText.trimmingCharacters(in: .whitespaces).isEmpty }

    /// Some thread of the project has a place you gave it: it can go back to newest first.
    func isOrdered(_ project: RemoteProject) -> Bool {
        client.snapshot?.threads.contains { $0.projectId == project.id && $0.order != nil } == true
    }

    /// A thread dragged to another place in its project. The whole project's order goes to the host, with its teams
    /// where they were (on the computer they are listed among the threads): the threads take the new order in
    /// the places threads had.
    func move(in section: ProjectSection, from: IndexSet, to: Int) {
        var moved = section.threads
        moved.move(fromOffsets: from, toOffset: to)
        let alone = Set(moved.map(\.id))
        let teamOf = Dictionary(section.teams.flatMap { team in team.threads.map { ($0.id, team) } }, uniquingKeysWith: { first, _ in first })
        let all = (client.snapshot?.threads ?? []).filter { alone.contains($0.id) || teamOf[$0.id] != nil }
        var seen = Set<String>()
        var next = moved.makeIterator()
        var ids: [UUID] = []
        for thread in all.sortedForList() {
            if alone.contains(thread.id) {
                if let t = next.next() { ids.append(t.id) }
            } else if let team = teamOf[thread.id], seen.insert(team.id).inserted {
                ids += team.threads.map(\.id)
            }
        }
        client.reorderThreads(in: section.project.id, ids)
    }

    /// The project's threads newest first again.
    func sortByActivity(_ project: RemoteProject) {
        client.reorderThreads(in: project.id, [])
    }

    func account(for thread: RemoteThreadSummary) -> RemoteAccount? { client.account(thread.accountId) }

    func newThread(in project: RemoteProject) async {
        creatingIn = project.id
        defer { creatingIn = nil }
        if let id = await client.createThread(in: project.id) { path.append(id) }
    }

    func refresh() async {
        client.send(.refreshUsage)
        try? await Task.sleep(for: .seconds(1))
    }

    func retry() { client.reconnect() }
}

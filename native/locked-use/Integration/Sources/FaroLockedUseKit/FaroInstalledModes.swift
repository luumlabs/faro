import Darwin
import Foundation

/// The modes of what the installer puts in /Library, set rather than inherited.
///
/// Copying keeps the modes a component arrives with (ditto into staging, FileManager.copyItem into /Library). Build 12
/// was assembled under `umask 077`, so its broker and Guardian were installed root:wheel 0700. Every client checks the
/// broker's code signature before each connection, and macOS reads the broker's file to do it: from her user that read
/// failed (EACCES), and no step on her unlocked Mac could be authorized. Signed code root installs is readable by
/// everyone and writable only by root: folders and executables 0755, every other file 0644.
public enum FaroInstalledModes {
    public enum Failure: Error, Equatable {
        /// A link, a device, a socket or a FIFO: nothing the installer copies contains one.
        case unexpectedEntry(String)
        case wrongOwner(String)
        case unreadable(String, Int32)
        case notApplied(String, Int32)
    }

    /// Sets the modes of `url` and of everything inside it. The whole tree is checked first, without following links,
    /// and nothing is changed when any entry is a link or a special file, or is not owned by `owner`.
    public static func normalize(_ url: URL, owner: uid_t) throws {
        var entries: [(path: String, mode: mode_t)] = []
        try collect(url.path, owner: owner, into: &entries)
        for entry in entries {
            guard fchmodat(AT_FDCWD, entry.path, entry.mode, AT_SYMLINK_NOFOLLOW) == 0 else {
                throw Failure.notApplied(entry.path, errno)
            }
            var info = stat()
            guard lstat(entry.path, &info) == 0, info.st_mode & 0o7777 == entry.mode else {
                throw Failure.notApplied(entry.path, errno)
            }
        }
    }

    /// The mode an installed entry gets: anything its owner could open or run is open and runnable by everyone.
    static func mode(of info: stat) -> mode_t {
        let kind = info.st_mode & S_IFMT
        return kind == S_IFDIR || info.st_mode & 0o111 != 0 ? 0o755 : 0o644
    }

    private static func collect(_ path: String, owner: uid_t, into entries: inout [(path: String, mode: mode_t)]) throws {
        var info = stat()
        guard lstat(path, &info) == 0 else { throw Failure.unreadable(path, errno) }
        let kind = info.st_mode & S_IFMT
        guard kind == S_IFDIR || kind == S_IFREG else { throw Failure.unexpectedEntry(path) }
        guard info.st_uid == owner else { throw Failure.wrongOwner(path) }
        entries.append((path, mode(of: info)))
        guard kind == S_IFDIR else { return }
        let names: [String]
        do { names = try FileManager.default.contentsOfDirectory(atPath: path) }
        catch { throw Failure.unreadable(path, EACCES) }
        for name in names.sorted() {
            try collect(path + "/" + name, owner: owner, into: &entries)
        }
    }
}

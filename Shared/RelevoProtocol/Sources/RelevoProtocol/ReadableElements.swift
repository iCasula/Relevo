import Foundation

/// One element of a list, or nil if it doesn't decode.
private struct Readable<Element: Decodable>: Decodable {
    let value: Element?

    init(from decoder: Decoder) throws {
        value = try? Element(from: decoder)
    }
}

extension KeyedDecodingContainer {
    /// The elements of a list that decode, in their order; one that doesn't is left out. The list itself must be there.
    func decodeReadable<Element: Decodable>(_ type: [Element].Type, forKey key: Key) throws -> [Element] {
        try decode([Readable<Element>].self, forKey: key).compactMap(\.value)
    }
}

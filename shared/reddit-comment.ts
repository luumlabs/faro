/** Individual archive citations use Reddit's public permalink, with a stable post and comment ID. */
export function redditCommentIdentity(address: unknown) {
  if (typeof address !== 'string' || address.length > 2000) return
  const match = /^https:\/\/www\.reddit\.com\/(?:r\/([a-z0-9_]{2,24})\/)?comments\/([a-z0-9]{5,10})\/[a-z0-9_%~-]+\/([a-z0-9]{1,32})\/?$/i.exec(address)
  if (match) return { post: match[2]!.toLowerCase(), comment: match[3]!.toLowerCase(), community: match[1] }
}

export interface RedditCommentCitation {
  url: string
  author?: string
}

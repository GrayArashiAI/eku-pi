import re

from yt_dlp.extractor.bilibili import BilibiliBaseIE
from yt_dlp.extractor.common import SearchInfoExtractor
from yt_dlp.utils import ExtractorError, int_or_none, parse_duration, unescapeHTML


class BiliWbiSearchIE(BilibiliBaseIE, SearchInfoExtractor):
    """Bilibili video search through the endpoint its site uses now.

    yt-dlp's own bilisearch asks the old endpoint, which refuses most searches, and then opens the
    page of every result. This one lists what the search itself returns: two requests in all.
    """

    IE_DESC = 'Bilibili video search, first page'
    _MAX_RESULTS = 20
    _SEARCH_KEY = 'biliwbisearch'
    # Codes that turn the request down as unwanted traffic.
    _REFUSAL_CODES = (-352, -412)

    def _search_results(self, query):
        reply = self._download_json(
            'https://api.bilibili.com/x/web-interface/wbi/search/type', query,
            note='Searching', errnote='Unable to search',
            query=self._sign_wbi({'search_type': 'video', 'keyword': query, 'page': 1}, query),
            headers=self._HEADERS)
        code = reply.get('code')
        data = reply.get('data') or {}
        # The server reads "Request is blocked by server" as a refusal.
        if code in self._REFUSAL_CODES:
            raise ExtractorError(f'Request is blocked by server ({code})', expected=True)
        if code != 0:
            raise ExtractorError(f'Unable to search: {code} {reply.get("message")}', expected=True)
        if 'result' not in data and data.get('v_voucher'):
            raise ExtractorError('Request is blocked by server (captcha wanted)', expected=True)
        for video in data.get('result') or []:
            # Courses are listed among the videos, without a BV id.
            if video.get('type') != 'video' or not video.get('bvid'):
                continue
            yield self.url_result(
                f'https://www.bilibili.com/video/{video["bvid"]}', 'BiliBili', video['bvid'],
                # The matched words come marked up; everything else of the title stays as it is.
                unescapeHTML(re.sub(r'</?em\b[^>]*>', '', video['title'])),
                uploader=video.get('author'),
                timestamp=int_or_none(video.get('pubdate')),
                duration=parse_duration(video.get('duration')),
                view_count=int_or_none(video.get('play')))

from ctbk.gbfs_cli import _body_diff


def test_body_diff_names_the_first_difference():
	a = {'records': [{'dt': 1, 'n': 2}, {'dt': 2, 'n': 3}], 'reducer': 'sum'}
	assert _body_diff(a, {**a, 'records': [{'dt': 1, 'n': 2}, {'dt': 2, 'n': 4}]}) == 'records: [1] n: 3 vs 4'
	assert _body_diff(a, {**a, 'records': a['records'][:1]}) == 'records: 2 vs 1 items'
	assert _body_diff(a, {'records': a['records']}) == "keys ['records', 'reducer'] vs ['records']"
	assert _body_diff({'http_status': 503}, a) == "keys ['http_status'] vs ['records', 'reducer']"

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {MockRateOracle} from "../src/MockRateOracle.sol";
import {RateOracleVectors} from "./RateOracleVectors.sol";

/// Binds the replay template to the test-only MockRateOracle. Copy this file
/// and point the hooks at the real RateOracle.sol to check it.
abstract contract MockRateOracleBinding is RateOracleVectors {
    function _deploy(Policy memory p, address keeper) internal virtual override returns (address) {
        return address(new MockRateOracle(keeper, p.floor, p.ceiling, p.maxStepBps, p.minGap, p.maxAge));
    }

    function _push(address oracle, uint256[] memory rates) internal override {
        MockRateOracle(oracle).pushRates(rates);
    }

    function _pricedCall(address oracle) internal view override {
        MockRateOracle(oracle).checkFresh();
    }

    function _revertData(string memory reason, int256 coin) internal pure override returns (bytes memory) {
        bytes32 r = keccak256(bytes(reason));
        if (r == keccak256("NOT_KEEPER")) return abi.encodeWithSelector(MockRateOracle.NotKeeper.selector);
        if (r == keccak256("BAD_LENGTH")) return abi.encodeWithSelector(MockRateOracle.BadLength.selector);
        if (r == keccak256("TOO_SOON")) return abi.encodeWithSelector(MockRateOracle.TooSoon.selector);
        if (r == keccak256("ZERO_RATE")) return abi.encodeWithSelector(MockRateOracle.ZeroRate.selector, uint256(coin));
        if (r == keccak256("OUT_OF_BOUNDS")) return abi.encodeWithSelector(MockRateOracle.OutOfBounds.selector, uint256(coin));
        if (r == keccak256("STEP_TOO_LARGE")) return abi.encodeWithSelector(MockRateOracle.StepTooLarge.selector, uint256(coin));
        if (r == keccak256("NO_RATE")) return abi.encodeWithSelector(MockRateOracle.NoRate.selector);
        if (r == keccak256("STALE")) return abi.encodeWithSelector(MockRateOracle.Stale.selector);
        revert(string.concat("unknown reason ", reason));
    }

    function _rate(address oracle, uint256 coin) internal view override returns (uint256) {
        return MockRateOracle(oracle).rate(coin);
    }

    function _lastUpdate(address oracle) internal view override returns (uint256) {
        return MockRateOracle(oracle).lastUpdate();
    }

}

contract MockRateOracleVectorsTest is MockRateOracleBinding {
    function test_boundaries2coin() public {
        _replaySuite("boundaries-2coin");
    }

    function test_feed2coin() public {
        _replaySuite("feed-2coin");
    }

    function test_feed3coin() public {
        _replaySuite("feed-3coin");
    }

    function test_feed4coin() public {
        _replaySuite("feed-4coin");
    }
}
